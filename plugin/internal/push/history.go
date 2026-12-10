// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package push

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"time"

	"navidrome-wrapped/plugin/internal/scrobble"
)

// History push: replays the plugin's stored play records to the service through
// POST /api/events (idempotent; the service dedupes on user+track+minute), so the
// service's per-play records hold the full history and not only live scrobbles.
const (
	// MaxBatchEvents mirrors the service's MAX_BATCH_EVENTS default (500).
	MaxBatchEvents = 500
	// MaxBatchBytes keeps a batch well under the service's 1 MiB MAX_BODY_BYTES.
	MaxBatchBytes = 600 * 1024
	// MaxBatchesPerRun bounds one rebuild: 20 x 500 = 10k records per user per run.
	MaxBatchesPerRun = 20
	// MaxRunTime is a wall-clock budget for one user's history push.
	MaxRunTime = 10 * time.Second
)

// ErrNoBatchEndpoint means the service answered 404: it predates POST /api/events.
var ErrNoBatchEndpoint = errors.New("service has no /api/events batch endpoint")

// KV is the slice of the KVStore the watermark needs (satisfied by a thin host adapter or a fake).
type KV interface {
	Get(key string) ([]byte, bool, error)
	Set(key string, value []byte) error
}

// WatermarkKey is meta:<user>:pushedThrough: the highest playedAt the service has acknowledged.
func WatermarkKey(user string) string { return "meta:" + user + ":pushedThrough" }

// BatchResult is the service's answer to one batch.
type BatchResult struct {
	Accepted   int `json:"accepted"`
	Duplicates int `json:"duplicates"`
	Rejected   int `json:"rejected"`
}

// Events POSTs payloads (each one EventPayload output, no artworkThumb) as one batch.
func Events(serviceURL, token string, payloads []string) (BatchResult, error) {
	body := make([]byte, 0, 64+len(payloads)*512)
	body = append(body, `{"events":[`...)
	for i, p := range payloads {
		if i > 0 {
			body = append(body, ',')
		}
		body = append(body, p...)
	}
	body = append(body, `]}`...)
	resp, err := postBody(serviceURL+"/api/events", token, string(body))
	var se *StatusError
	if errors.As(err, &se) && se.Code == 404 {
		return BatchResult{}, ErrNoBatchEndpoint
	}
	if err != nil {
		return BatchResult{}, err
	}
	var r BatchResult
	_ = json.Unmarshal(resp, &r) // a 2xx with an unparsable body still counts as acknowledged
	return r, nil
}

// HistoryStats summarizes one PushHistory run.
type HistoryStats struct {
	Batches, Sent, Accepted, Duplicates, Rejected int
	// More is true when records remain unpushed (cap/time budget hit); run again later.
	More bool
	// Unsupported is true when the service has no batch endpoint (nothing was pushed).
	Unsupported bool
}

// PushHistory sends the user's records with playedAt > watermark, ascending, in batches, and
// advances the watermark only after each 2xx. A batch is never cut inside a run of equal
// playedAt values (the watermark is "everything <= this is acked"), unless the run is longer
// than the whole batch. The watermark only moves forward, so concurrent rebuilds are harmless.
func PushHistory(kv KV, serviceURL, token, user string, recs []scrobble.PlayRecord, now func() time.Time) (HistoryStats, error) {
	var st HistoryStats
	wm := readWatermark(kv, user)
	todo := make([]scrobble.PlayRecord, 0, len(recs))
	for _, r := range recs {
		if r.PlayedAt > wm && r.TrackID != "" {
			r.ArtworkThumb = "" // thumbs are not allowed in batches
			todo = append(todo, r)
		}
	}
	sort.SliceStable(todo, func(i, j int) bool { return todo[i].PlayedAt < todo[j].PlayedAt })
	deadline := now().Add(MaxRunTime)
	for len(todo) > 0 {
		if st.Batches >= MaxBatchesPerRun || now().After(deadline) {
			st.More = true
			return st, nil
		}
		n, payloads := nextBatch(user, todo)
		res, err := Events(serviceURL, token, payloads)
		if errors.Is(err, ErrNoBatchEndpoint) {
			st.Unsupported = true
			return st, nil
		}
		if err != nil {
			st.More = true
			return st, fmt.Errorf("push history batch: %w", err)
		}
		st.Batches++
		st.Sent += n
		st.Accepted += res.Accepted
		st.Duplicates += res.Duplicates
		st.Rejected += res.Rejected
		if err := advanceWatermark(kv, user, todo[n-1].PlayedAt); err != nil {
			return st, err
		}
		todo = todo[n:]
	}
	return st, nil
}

// nextBatch picks how many leading records go in the next batch (count and byte caps, not
// splitting an equal-playedAt run) and returns their payloads.
func nextBatch(user string, todo []scrobble.PlayRecord) (int, []string) {
	payloads := make([]string, 0, MaxBatchEvents)
	size := 0
	for i := 0; i < len(todo) && i < MaxBatchEvents; i++ {
		p, err := EventPayload(user, todo[i])
		if err != nil {
			p = "null" // marshal can't really fail; the service counts a null entry as rejected
		}
		if size+len(p)+1 > MaxBatchBytes && len(payloads) > 0 {
			break
		}
		payloads = append(payloads, p)
		size += len(p) + 1
	}
	n := len(payloads)
	if n < len(todo) { // more follow: don't end inside a same-playedAt run
		last := todo[n-1].PlayedAt
		if todo[n].PlayedAt == last {
			k := n
			for k > 1 && todo[k-1].PlayedAt == last {
				k--
			}
			if todo[k-1].PlayedAt != last { // found a clean cut at k
				n, payloads = k, payloads[:k]
			}
		}
	}
	return n, payloads
}

func readWatermark(kv KV, user string) int64 {
	b, ok, err := kv.Get(WatermarkKey(user))
	if err != nil || !ok {
		return 0
	}
	n, err := strconv.ParseInt(string(b), 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// advanceWatermark re-reads the stored value and only ever raises it.
func advanceWatermark(kv KV, user string, to int64) error {
	if readWatermark(kv, user) >= to {
		return nil
	}
	return kv.Set(WatermarkKey(user), []byte(strconv.FormatInt(to, 10)))
}

// LowerWatermark makes sure records with playedAt >= from are pushed again: it sets the
// watermark to from-1 when it is currently higher. Used after a backfill added records older
// than what was already acknowledged. Re-sending is safe (the service dedupes).
func LowerWatermark(kv KV, user string, from int64) error {
	if from <= 0 {
		return nil
	}
	if readWatermark(kv, user) < from {
		return nil
	}
	return kv.Set(WatermarkKey(user), []byte(strconv.FormatInt(from-1, 10)))
}
