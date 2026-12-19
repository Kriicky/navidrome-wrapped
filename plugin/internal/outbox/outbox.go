// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Package outbox is the plugin's only play storage: a tiny retry queue in the KVStore.
//
// The companion service's events.jsonl is the single source of truth for plays. The plugin pushes
// every play straight to it; only when that push fails is the play parked here under
// outbox:<user>:<minute>:<trackId> and re-sent in batches (POST /api/events, which the service
// dedupes per user+track+minute) by a scheduled task. Entries are deleted after the service
// acknowledges them, and the queue is bounded (oldest dropped, with a warning), so the KVStore
// stays small no matter how long the service is away.
//
// The same flush also drains legacy play:<user>:<minute>:<trackId> rows left by plugin versions
// before 0.2.0 (which kept every play in the KVStore): they are sent and deleted like outbox
// entries, so nothing is lost if the one-off migration was skipped.
package outbox

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"

	"navidrome-wrapped/plugin/internal/push"
	"navidrome-wrapped/plugin/internal/scrobble"
)

const (
	// Prefix is the key prefix of queued plays.
	Prefix = "outbox:"
	// LegacyPrefix is where pre-0.2.0 versions stored every play.
	LegacyPrefix = "play:"
	// MaxEntries bounds the queue; past it the oldest entries are dropped (about 0.7 KB each).
	MaxEntries = 1000
	// MaxValueBytes bounds one entry (a record's thumbnail is stripped; the artist list goes next).
	MaxValueBytes = 4096
	// BatchSize is how many entries go in one POST /api/events.
	BatchSize = 100
	// MaxBatchBytes keeps a batch well under the service's 1 MiB body limit.
	MaxBatchBytes = 600 * 1024
	// DefaultBudget is the wall-clock budget of one flush: inside the host's 30s scheduler deadline
	// even if the last POST runs into its 10s timeout.
	DefaultBudget = 15 * time.Second
)

// Store is the slice of the KVStore the outbox uses (HostStore for the real one, a fake in tests).
type Store interface {
	Get(key string) ([]byte, bool, error)
	GetMany(keys []string) (map[string][]byte, error)
	Set(key string, value []byte) error
	Delete(key string) error
	List(prefix string) ([]string, error)
}

// HostStore adapts the Navidrome KVStore host service.
type HostStore struct{}

func (HostStore) Get(key string) ([]byte, bool, error) { return ndhost.KVStoreGet(key) }
func (HostStore) Set(key string, v []byte) error       { return ndhost.KVStoreSet(key, v) }
func (HostStore) Delete(key string) error              { return ndhost.KVStoreDelete(key) }
func (HostStore) List(prefix string) ([]string, error) { return ndhost.KVStoreList(prefix) }
func (HostStore) GetMany(keys []string) (map[string][]byte, error) {
	return ndhost.KVStoreGetMany(keys)
}

func esc(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "%", "%25"), ":", "%3A")
}

// Key is outbox:<user>:<minute bucket>:<trackId> (user and track percent-escaped like scrobble.PlayKey).
func Key(user string, playedAt int64, trackID string) string {
	return Prefix + esc(user) + ":" + strconv.FormatInt(playedAt/scrobble.PlayBucketSec, 10) + ":" + esc(trackID)
}

// parseKey splits <prefix><user>:<minute>:<track>; ok=false for anything else.
func parseKey(prefix, key string) (user string, minute int64, ok bool) {
	if !strings.HasPrefix(key, prefix) {
		return "", 0, false
	}
	parts := strings.SplitN(key[len(prefix):], ":", 3)
	if len(parts) != 3 || parts[0] == "" {
		return "", 0, false
	}
	n, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || n < 0 {
		return "", 0, false
	}
	if n > scrobble.LegacySecondsThreshold { // legacy second-granularity segment
		n /= scrobble.PlayBucketSec
	}
	return scrobble.UnescSeg(parts[0]), n, true
}

// Enqueue parks one play for a later push. Within a minute bucket a "report" record (it knows
// playedMs) is never replaced by a "scrobble" one, mirroring the service's own dedupe. When the
// queue is over MaxEntries afterwards, the oldest entries are dropped with a warning.
func Enqueue(s Store, user string, rec scrobble.PlayRecord, warn func(string)) error {
	rec.ArtworkThumb = "" // thumbs never go through the batch endpoint, and they are 90% of a record's size
	key := Key(user, rec.PlayedAt, rec.TrackID)
	if old, ok, err := s.Get(key); err == nil && ok {
		var o scrobble.PlayRecord
		if json.Unmarshal(old, &o) == nil && o.Source == "report" && rec.Source != "report" {
			return nil
		}
	}
	val, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	if len(val) > MaxValueBytes {
		rec.Artists = nil
		if val, err = json.Marshal(rec); err != nil {
			return err
		}
		if len(val) > MaxValueBytes {
			return fmt.Errorf("outbox entry %s is %d bytes (max %d)", key, len(val), MaxValueBytes)
		}
	}
	if err := s.Set(key, val); err != nil {
		return err
	}
	return trim(s, warn)
}

// trim drops the oldest entries beyond MaxEntries.
func trim(s Store, warn func(string)) error {
	keys, err := s.List(Prefix)
	if err != nil || len(keys) <= MaxEntries {
		return err
	}
	sortKeys(keys)
	drop := keys[:len(keys)-MaxEntries]
	for _, k := range drop {
		if err := s.Delete(k); err != nil {
			return err
		}
	}
	if warn != nil {
		warn(fmt.Sprintf("outbox over %d entries: dropped the %d oldest unsent plays (service unreachable for too long?)", MaxEntries, len(drop)))
	}
	return nil
}

// sortKeys orders keys oldest-first by their minute segment (key text breaks ties).
func sortKeys(keys []string) {
	min := func(k string) int64 {
		for _, p := range []string{Prefix, LegacyPrefix} {
			if _, m, ok := parseKey(p, k); ok {
				return m
			}
		}
		return 0
	}
	sort.SliceStable(keys, func(i, j int) bool {
		a, b := min(keys[i]), min(keys[j])
		if a != b {
			return a < b
		}
		return keys[i] < keys[j]
	})
}

// Pending counts queued entries (outbox and legacy play rows).
func Pending(s Store) int {
	n := 0
	for _, p := range []string{Prefix, LegacyPrefix} {
		if keys, err := s.List(p); err == nil {
			n += len(keys)
		}
	}
	return n
}

// Sender posts one batch of EventPayload strings (push.Events in production).
type Sender func(payloads []string) (push.BatchResult, error)

// Result summarises one Flush.
type Result struct {
	Sent, Accepted, Duplicates, Rejected int
	// Dropped counts unreadable entries that were deleted.
	Dropped int
	// More is true when entries remain because the budget ran out (not because a send failed).
	More bool
	// Legacy counts how many of Sent came from legacy play:* rows.
	Legacy int
}

// Flush sends queued plays, queued outbox entries first, then legacy play rows, oldest first, in
// batches until the queue is empty, the budget is spent, or a send fails (the first failure stops
// the run: the service is down, retry on the next schedule). An entry is deleted only after the
// batch containing it got a 2xx.
func Flush(s Store, send Sender, budget time.Duration, now func() time.Time) (Result, error) {
	var res Result
	if now == nil {
		now = time.Now
	}
	if budget <= 0 {
		budget = DefaultBudget
	}
	deadline := now().Add(budget)
	type item struct {
		key, prefix string
	}
	var todo []item
	for _, p := range []string{Prefix, LegacyPrefix} {
		keys, err := s.List(p)
		if err != nil {
			return res, fmt.Errorf("list %s: %w", p, err)
		}
		sortKeys(keys)
		for _, k := range keys {
			todo = append(todo, item{k, p})
		}
	}
	for len(todo) > 0 {
		if now().After(deadline) {
			res.More = true
			return res, nil
		}
		n := len(todo)
		if n > BatchSize {
			n = BatchSize
		}
		chunk := todo[:n]
		keys := make([]string, n)
		for i, it := range chunk {
			keys[i] = it.key
		}
		vals, err := s.GetMany(keys)
		if err != nil {
			return res, fmt.Errorf("read outbox: %w", err)
		}
		var payloads []string
		var sent []item // entries whose payload is in this batch
		var bad []string
		size, taken := 0, 0 // taken: leading entries of the chunk handled by this batch
		for _, it := range chunk {
			user, _, ok := parseKey(it.prefix, it.key)
			v, have := vals[it.key]
			var rec scrobble.PlayRecord
			if !ok || !have || json.Unmarshal(v, &rec) != nil || rec.TrackID == "" {
				bad = append(bad, it.key)
				taken++
				continue
			}
			rec.ArtworkThumb = ""
			p, perr := push.EventPayload(user, rec)
			if perr != nil {
				bad = append(bad, it.key)
				taken++
				continue
			}
			if size+len(p)+1 > MaxBatchBytes && len(payloads) > 0 {
				break // the rest of the chunk goes in the next batch
			}
			payloads = append(payloads, p)
			sent = append(sent, it)
			size += len(p) + 1
			taken++
		}
		for _, k := range bad {
			if derr := s.Delete(k); derr != nil {
				return res, derr
			}
			res.Dropped++
		}
		if len(payloads) > 0 {
			r, serr := send(payloads)
			if serr != nil {
				return res, fmt.Errorf("flush outbox: %w", serr)
			}
			res.Sent += len(payloads)
			res.Accepted += r.Accepted
			res.Duplicates += r.Duplicates
			res.Rejected += r.Rejected
			for _, it := range sent {
				if derr := s.Delete(it.key); derr != nil {
					return res, derr
				}
				if it.prefix == LegacyPrefix {
					res.Legacy++
				}
			}
		}
		todo = todo[taken:]
	}
	return res, nil
}
