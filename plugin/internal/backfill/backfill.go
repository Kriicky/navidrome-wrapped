// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Backfill seeds play:* records from Navidrome's native scrobbles table
// (scrobbleRetriever host service, ≥v0.64).
//
// Completeness model: a per-user KV marker meta:<user>:backfill holds a State
// {done, cursor, from, through}. A backfill covers the scrobbles in
// [from, through] where from = max(first scrobble, retention cutoff) and
// through = the moment it started; scrobbles after that are captured live.
// The cursor is an offset into that fixed, ascending query and is persisted
// after every page, so a run bounded by time resumes where it stopped.
// Existing live records do NOT count as "backfilled": the marker, not the
// presence of play:* keys, decides.
//
// Plays that predate scrobble history (annotation play_count only, no
// timestamps) are intentionally NOT synthesized into play records: that would
// invent timestamps and double count against real scrobbles.
//
// The Retriever interface abstracts the host service so backfill logic is
// unit-testable on host Go without wasm.
package backfill

import (
	"encoding/json"
	"fmt"
	"time"

	"navidrome-wrapped/plugin/internal/scrobble"
)

// Retriever abstracts the scrobbleRetriever host service. The real
// implementation wraps ndhost.ScrobbleRetrieverGetScrobbles etc.; tests
// supply a fake.
type Retriever interface {
	// GetScrobbles returns one page of scrobbles for a user.
	// Options: FromTimestamp, ToTimestamp, Descending, MaxItems, Offset.
	// Returns the page + next-page options (nil when exhausted).
	GetScrobbles(username string, opts ScrobbleOptions) ([]ScrobbleRef, *ScrobbleOptions, error)
	// GetFirstTimestamp returns the unix timestamp of the oldest scrobble, or nil.
	GetFirstTimestamp(username string) (*int64, error)
	// GetLastTimestamp returns the unix timestamp of the most recent scrobble, or nil.
	GetLastTimestamp(username string) (*int64, error)
	// GetScrobbleCount returns the number of scrobbles in a range.
	GetScrobbleCount(username string, opts ScrobbleCountOptions) (int64, error)
}

// ScrobbleOptions is one page request (same shape as the host service).
type ScrobbleOptions struct {
	FromTimestamp *int64 `json:"fromTimestamp"`
	ToTimestamp   *int64 `json:"toTimestamp"`
	Descending    bool   `json:"descending"`
	MaxItems      int    `json:"maxItems"`
	Offset        int    `json:"offset"`
}

// ScrobbleCountOptions is a count-range request.
type ScrobbleCountOptions struct {
	FromTimestamp *int64 `json:"fromTimestamp"`
	ToTimestamp   *int64 `json:"toTimestamp"`
}

// ScrobbleRef is one scrobble row (id, mediaFileId, submissionTime).
type ScrobbleRef struct {
	ID             int64  `json:"id"`
	MediaFileID    string `json:"mediaFileId"`
	SubmissionTime int64  `json:"submissionTime"`
}

// Store abstracts KVStore persistence (the plugin's KVStore host service).
type Store interface {
	Set(key string, value []byte) error
	Get(key string) ([]byte, bool, error)
	List(prefix string) ([]string, error)
}

// MetadataResolver resolves a mediaFileID to a PlayRecord's track fields.
// The real implementation calls SubsonicAPICall (getSong / getAlbumList2)
// and builds a PlayRecord from the response. Tests supply a fake.
type MetadataResolver interface {
	// Resolve returns a PlayRecord for the given mediaFileID + timestamp.
	// trackID, title, album, artist, artists, durationSec are filled.
	// playedMs is nil (backfill doesn't know position), counted is true.
	Resolve(mediaFileID string, playedAt int64) (scrobble.PlayRecord, error)
}

// Backfiller seeds play:* records for a user from their scrobble history.
type Backfiller struct {
	Retriever Retriever
	Resolver  MetadataResolver
	Store     Store
	// PageSize is the maxItems per GetScrobbles call (default 500; the host caps at 5000).
	PageSize int
	// MaxDuration bounds one Run (default 12s); the cursor resumes the next run.
	MaxDuration time.Duration
	// Now is the clock (default time.Now).
	Now func() time.Time
	// MinTimestamp excludes scrobbles older than this unix time (the retainDays cutoff; 0 = none).
	MinTimestamp int64
	// StorageUsed reports KVStore bytes in use (nil = no budget check).
	StorageUsed func() (int64, error)
	// StorageCeiling is the total KV bytes backfilling may fill the store to (0 = no check).
	StorageCeiling int64
}

// EstimatedRecordBytes is a conservative per-record KV footprint (key + JSON value + overhead)
// of a backfilled play; TestRecordSizeEstimate pins it against a real record.
const EstimatedRecordBytes = 450

// State is the persisted backfill marker (meta:<user>:backfill).
type State struct {
	Done    bool  `json:"done"`
	Cursor  int   `json:"cursor"`  // offset consumed within the [From, Through] ascending query
	From    int64 `json:"from"`    // lower bound (unix s)
	Through int64 `json:"through"` // upper bound (unix s): when the backfill started
	Seeded  int   `json:"seeded"`  // records written so far
	Skipped int   `json:"skipped"` // oldest scrobbles left out for the KV budget
}

// StateKey is the per-user marker key.
func StateKey(user string) string { return "meta:" + user + ":backfill" }

// Result describes one Run.
type Result struct {
	Done       bool
	Seeded     int   // new records written this run
	Existing   int   // already present (live or earlier backfill): left untouched
	Unresolved int   // scrobbles whose track could not be resolved (skipped)
	MinAdded   int64 // lowest playedAt written this run (0 = none)
	Cursor     int
	Total      int // scrobbles in range (informational, first run only)
	Skipped    int // oldest scrobbles dropped for the KV budget
}

// LoadState reads the marker (ok=false when absent or unreadable).
func (b *Backfiller) LoadState(user string) (State, bool) {
	v, ok, err := b.Store.Get(StateKey(user))
	if err != nil || !ok {
		return State{}, false
	}
	var st State
	if json.Unmarshal(v, &st) != nil {
		return State{}, false
	}
	return st, true
}

func (b *Backfiller) saveState(user string, st State) error {
	v, _ := json.Marshal(st)
	return b.Store.Set(StateKey(user), v)
}

// Run advances the user's backfill by one time-bounded step and persists progress.
// Done=true means the whole history in range is covered; the marker is then final.
func (b *Backfiller) Run(user string) (Result, error) {
	var res Result
	if b.PageSize <= 0 {
		b.PageSize = 500
	}
	if b.MaxDuration <= 0 {
		b.MaxDuration = 12 * time.Second
	}
	now := b.Now
	if now == nil {
		now = time.Now
	}
	deadline := now().Add(b.MaxDuration)

	st, ok := b.LoadState(user)
	if ok && st.Done {
		res.Done = true
		return res, nil
	}
	if !ok {
		first, err := b.Retriever.GetFirstTimestamp(user)
		if err != nil {
			return res, fmt.Errorf("first timestamp: %w", err)
		}
		st = State{Through: now().Unix()}
		if first == nil {
			st.Done = true // no scrobble history at all: nothing to import
			res.Done = true
			return res, b.saveState(user, st)
		}
		st.From = *first
		if b.MinTimestamp > st.From {
			st.From = b.MinTimestamp
		}
		from, through := st.From, st.Through
		total, err := b.Retriever.GetScrobbleCount(user, ScrobbleCountOptions{FromTimestamp: &from, ToTimestamp: &through})
		if err != nil {
			return res, fmt.Errorf("scrobble count: %w", err)
		}
		res.Total = int(total)
		// KV budget: keep the newest scrobbles that fit under the ceiling.
		if b.StorageCeiling > 0 && b.StorageUsed != nil {
			if used, uerr := b.StorageUsed(); uerr == nil {
				room := (b.StorageCeiling - used) / EstimatedRecordBytes
				if room < 0 {
					room = 0
				}
				if total > room {
					st.Skipped = int(total - room)
					st.Cursor = st.Skipped
				}
			}
		}
		if err := b.saveState(user, st); err != nil {
			return res, err
		}
	}
	res.Skipped = st.Skipped

	from, through := st.From, st.Through
	cache := map[string]cachedRec{}
	for {
		refs, next, err := b.Retriever.GetScrobbles(user, ScrobbleOptions{
			FromTimestamp: &from, ToTimestamp: &through, MaxItems: b.PageSize, Offset: st.Cursor,
		})
		if err != nil {
			return res, fmt.Errorf("get scrobbles: %w", err)
		}
		if len(refs) == 0 {
			st.Done = true
			break
		}
		for _, ref := range refs {
			if now().After(deadline) {
				return b.finish(user, st, &res, nil)
			}
			if err := b.seed(user, ref, cache, &res, &st); err != nil {
				return b.finish(user, st, &res, err) // KV write failed: do not skip this scrobble
			}
			st.Cursor++
		}
		if next == nil { // host: no further page
			st.Done = true
			break
		}
		if err := b.saveState(user, st); err != nil {
			return res, err
		}
	}
	return b.finish(user, st, &res, nil)
}

func (b *Backfiller) finish(user string, st State, res *Result, err error) (Result, error) {
	res.Cursor = st.Cursor
	res.Done = st.Done
	if serr := b.saveState(user, st); serr != nil && err == nil {
		err = serr
	}
	return *res, err
}

type cachedRec struct {
	rec scrobble.PlayRecord
	err error
}

// seed writes one scrobble as a backfill record unless its key already exists.
func (b *Backfiller) seed(user string, ref ScrobbleRef, cache map[string]cachedRec, res *Result, st *State) error {
	key := scrobble.PlayKey(user, ref.SubmissionTime, ref.MediaFileID)
	if _, exists, gerr := b.Store.Get(key); gerr == nil && exists {
		res.Existing++ // live or earlier backfill record for the same play: never touch it
		return nil
	}
	c, hit := cache[ref.MediaFileID]
	if !hit {
		c.rec, c.err = b.Resolver.Resolve(ref.MediaFileID, ref.SubmissionTime)
		cache[ref.MediaFileID] = c
	}
	if c.err != nil {
		res.Unresolved++ // deleted/filtered track
		return nil
	}
	rec := c.rec
	rec.Source = "backfill"
	rec.PlayedAt = ref.SubmissionTime
	// Track IDs: the key uses the scrobble's mediaFileId; keep the record consistent with it.
	if rec.TrackID == "" {
		rec.TrackID = ref.MediaFileID
	}
	// A live record's key is built from the capture-time track id, which equals mediaFileId.
	key = scrobble.PlayKey(user, rec.PlayedAt, rec.TrackID)
	if _, exists, gerr := b.Store.Get(key); gerr == nil && exists {
		res.Existing++
		return nil
	}
	val, merr := scrobble.MarshalPlay(rec)
	if merr != nil {
		res.Unresolved++
		return nil
	}
	if serr := b.Store.Set(key, []byte(val)); serr != nil {
		return fmt.Errorf("kvstore set %s: %w", key, serr)
	}
	res.Seeded++
	st.Seeded++
	if res.MinAdded == 0 || rec.PlayedAt < res.MinAdded {
		res.MinAdded = rec.PlayedAt
	}
	return nil
}
