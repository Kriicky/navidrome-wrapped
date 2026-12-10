// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package backfill

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"navidrome-wrapped/plugin/internal/scrobble"
)

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

// fakeRetriever pages through a fixed scrobble list.
type fakeRetriever struct {
	scrobbles []ScrobbleRef
	// pageSize simulates the host's max-page behavior: if set, GetScrobbles
	// returns at most that many items per call and supplies next options.
	pageSize int
	// failOnPage, when >= 0, errors on that page number (0-based). -1 = never fail.
	failOnPage int
	calls      int
}

func (f *fakeRetriever) GetScrobbles(username string, opts ScrobbleOptions) ([]ScrobbleRef, *ScrobbleOptions, error) {
	f.calls++
	if f.failOnPage >= 0 && f.calls == f.failOnPage+1 {
		return nil, nil, fmt.Errorf("host error on page %d", f.calls)
	}
	start := 0
	if opts.Offset > 0 {
		start = opts.Offset
	}
	if start >= len(f.scrobbles) {
		return nil, nil, nil
	}
	limit := len(f.scrobbles)
	if opts.MaxItems > 0 && opts.MaxItems < limit {
		limit = opts.MaxItems
	}
	if f.pageSize > 0 && f.pageSize < limit {
		limit = f.pageSize
	}
	end := start + limit
	if end > len(f.scrobbles) {
		end = len(f.scrobbles)
	}
	page := f.scrobbles[start:end]
	var next *ScrobbleOptions
	if end < len(f.scrobbles) {
		next = &ScrobbleOptions{Offset: end, MaxItems: limit, Descending: opts.Descending}
	}
	return page, next, nil
}

func (f *fakeRetriever) GetFirstTimestamp(username string) (*int64, error) {
	if len(f.scrobbles) == 0 {
		return nil, nil
	}
	ts := f.scrobbles[0].SubmissionTime
	return &ts, nil
}

func (f *fakeRetriever) GetLastTimestamp(username string) (*int64, error) {
	if len(f.scrobbles) == 0 {
		return nil, nil
	}
	ts := f.scrobbles[len(f.scrobbles)-1].SubmissionTime
	return &ts, nil
}

func (f *fakeRetriever) GetScrobbleCount(username string, opts ScrobbleCountOptions) (int64, error) {
	return int64(len(f.scrobbles)), nil
}

// fakeResolver maps mediaFileID → PlayRecord fields.
type fakeResolver struct {
	known map[string]scrobble.PlayRecord
}

func (f *fakeResolver) Resolve(mediaFileID string, playedAt int64) (scrobble.PlayRecord, error) {
	rec, ok := f.known[mediaFileID]
	if !ok {
		return scrobble.PlayRecord{}, fmt.Errorf("unknown media file %s", mediaFileID)
	}
	rec.PlayedAt = playedAt
	rec.Counted = true // backfill records always count (scrobbles table = counted plays)
	return rec, nil
}

// fakeStore is an in-memory KVStore.
type fakeStore struct {
	data map[string][]byte
}

func (f *fakeStore) Set(key string, value []byte) error {
	if f.data == nil {
		f.data = map[string][]byte{}
	}
	f.data[key] = value
	return nil
}

func (f *fakeStore) Get(key string) ([]byte, bool, error) {
	v, ok := f.data[key]
	return v, ok, nil
}

func (f *fakeStore) List(prefix string) ([]string, error) {
	var out []string
	for k := range f.data {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
			out = append(out, k)
		}
	}
	return out, nil
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

func TestBackfill_FullSeed(t *testing.T) {
	r := &fakeRetriever{
		failOnPage: -1,
		scrobbles: []ScrobbleRef{
			{ID: 1, MediaFileID: "mf-1", SubmissionTime: 1767225600},
			{ID: 2, MediaFileID: "mf-2", SubmissionTime: 1767312000},
			{ID: 3, MediaFileID: "mf-3", SubmissionTime: 1767398400},
		},
	}
	res := &fakeResolver{
		known: map[string]scrobble.PlayRecord{
			"mf-1": {TrackID: "mf-1", Title: "Song 1", Album: "Alb 1", Artist: "Art 1", DurationSec: 200},
			"mf-2": {TrackID: "mf-2", Title: "Song 2", Album: "Alb 2", Artist: "Art 2", DurationSec: 180},
			"mf-3": {TrackID: "mf-3", Title: "Song 3", Album: "Alb 3", Artist: "Art 3", DurationSec: 300},
		},
	}
	store := &fakeStore{}
	b := &Backfiller{Retriever: r, Resolver: res, Store: store}

	rr, err := b.Run("alice")
	seeded := rr.Seeded
	if err != nil {
		t.Fatal(err)
	}
	if seeded != 3 {
		t.Fatalf("seeded = %d, want 3", seeded)
	}
	if n := len(store.List2("play:")); n != 3 {
		t.Fatalf("store has %d play keys, want 3", n)
	}
	// Verify key schema: play:<user>:<ts/60>:<trackId>.
	if _, ok := store.data["play:alice:29453760:mf-1"]; !ok {
		t.Fatalf("key play:alice:29453760:mf-1 missing; keys: %v", keys(store.data))
	}
	// Verify record shape: source=backfill, counted=true, playedMs=nil.
	val, ok := store.data["play:alice:29453760:mf-1"]
	if !ok {
		t.Fatal("record missing")
	}
	rec, err := scrobble.UnmarshalPlay(string(val))
	if err != nil {
		t.Fatal(err)
	}
	if rec.Source != "backfill" {
		t.Fatalf("source = %q, want backfill", rec.Source)
	}
	if !rec.Counted {
		t.Fatal("counted = false, want true")
	}
	if rec.PlayedMs != nil {
		t.Fatalf("playedMs = %v, want nil", rec.PlayedMs)
	}
	if rec.Title != "Song 1" || rec.Artist != "Art 1" {
		t.Fatalf("record metadata wrong: %+v", rec)
	}
}

func TestBackfill_Paging(t *testing.T) {
	// 12 scrobbles, pageSize 5 → 3 pages (5+5+2).
	var scr []ScrobbleRef
	for i := 0; i < 12; i++ {
		scr = append(scr, ScrobbleRef{ID: int64(i + 1), MediaFileID: fmt.Sprintf("mf-%d", i), SubmissionTime: 1767225600 + int64(i)*3600})
	}
	r := &fakeRetriever{
		failOnPage: -1,
		scrobbles:  scr,
		pageSize:   5,
	}
	res := &fakeResolver{known: map[string]scrobble.PlayRecord{}}
	for i := 0; i < 12; i++ {
		res.known[fmt.Sprintf("mf-%d", i)] = scrobble.PlayRecord{
			TrackID: fmt.Sprintf("mf-%d", i), Title: fmt.Sprintf("Song %d", i),
			Album: "A", Artist: "Art", DurationSec: 200,
		}
	}
	store := &fakeStore{}
	b := &Backfiller{Retriever: r, Resolver: res, Store: store}

	rr, err := b.Run("alice")
	seeded := rr.Seeded
	if err != nil {
		t.Fatal(err)
	}
	if seeded != 12 {
		t.Fatalf("seeded = %d, want 12", seeded)
	}
	if r.calls != 3 {
		t.Fatalf("retriever calls = %d, want 3 (5+5+2 paging)", r.calls)
	}
}

func TestBackfill_SkipsUnresolvableTracks(t *testing.T) {
	r := &fakeRetriever{
		failOnPage: -1,
		scrobbles: []ScrobbleRef{
			{ID: 1, MediaFileID: "mf-known", SubmissionTime: 1767225600},
			{ID: 2, MediaFileID: "mf-gone", SubmissionTime: 1767312000},
		},
	}
	res := &fakeResolver{
		known: map[string]scrobble.PlayRecord{
			"mf-known": {TrackID: "mf-known", Title: "Known", Album: "A", Artist: "Art", DurationSec: 200},
		},
	}
	store := &fakeStore{}
	b := &Backfiller{Retriever: r, Resolver: res, Store: store}

	rr, err := b.Run("alice")
	seeded := rr.Seeded
	if err != nil {
		t.Fatal(err)
	}
	if seeded != 1 {
		t.Fatalf("seeded = %d, want 1 (mf-gone skipped)", seeded)
	}
}

func TestBackfill_HostErrorPropagates(t *testing.T) {
	r := &fakeRetriever{
		scrobbles:  []ScrobbleRef{{ID: 1, MediaFileID: "mf-1", SubmissionTime: 1767225600}},
		failOnPage: 0,
	}
	res := &fakeResolver{known: map[string]scrobble.PlayRecord{}}
	store := &fakeStore{}
	b := &Backfiller{Retriever: r, Resolver: res, Store: store}

	_, err := b.Run("alice")
	if err == nil {
		t.Fatal("expected error from failing retriever")
	}
}

func TestBackfill_EmptyHistory(t *testing.T) {
	r := &fakeRetriever{failOnPage: -1}
	res := &fakeResolver{known: map[string]scrobble.PlayRecord{}}
	store := &fakeStore{}
	b := &Backfiller{Retriever: r, Resolver: res, Store: store}

	rr, err := b.Run("alice")
	seeded := rr.Seeded
	if err != nil {
		t.Fatal(err)
	}
	if seeded != 0 {
		t.Fatalf("seeded = %d, want 0", seeded)
	}
}

func keys(m map[string][]byte) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func TestBackfill_DoesNotOverwriteReport(t *testing.T) {
	r := &fakeRetriever{failOnPage: -1, scrobbles: []ScrobbleRef{
		{ID: 1, MediaFileID: "mf-1", SubmissionTime: 1767225600},
		{ID: 2, MediaFileID: "mf-2", SubmissionTime: 1767312000},
	}}
	res := &fakeResolver{known: map[string]scrobble.PlayRecord{
		"mf-1": {TrackID: "mf-1", Title: "Song 1"},
		"mf-2": {TrackID: "mf-2", Title: "Song 2"},
	}}
	store := &fakeStore{}
	live := scrobble.PlayRecord{TrackID: "mf-1", Title: "Live", PlayerName: "web", PlayedAt: 1767225610, Source: "report"}
	lv, _ := scrobble.MarshalPlay(live)
	k := scrobble.PlayKey("alice", 1767225600, "mf-1")
	store.Set(k, []byte(lv))

	b := &Backfiller{Retriever: r, Resolver: res, Store: store}
	if _, err := b.Run("alice"); err != nil {
		t.Fatal(err)
	}
	got, _ := scrobble.UnmarshalPlay(string(store.data[k]))
	if got.Source != "report" || got.PlayerName != "web" {
		t.Errorf("report record overwritten: %+v", got)
	}
	if n := len(store.List2("play:")); n != 2 {
		t.Errorf("want live + 1 backfilled, got %d keys", n)
	}
}

// ---- completeness model ----

func mkHistory(n int, base int64) ([]ScrobbleRef, *fakeResolver) {
	var scr []ScrobbleRef
	res := &fakeResolver{known: map[string]scrobble.PlayRecord{}}
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("mf-%d", i%50)
		scr = append(scr, ScrobbleRef{ID: int64(i + 1), MediaFileID: id, SubmissionTime: base + int64(i)*600})
		res.known[id] = scrobble.PlayRecord{TrackID: id, Title: "T " + id, Album: "A", Artist: "Art", DurationSec: 200}
	}
	return scr, res
}

// Regression: the user already has live play:* records but no marker. The old gate
// (zero play keys) skipped the import forever.
func TestBackfill_ImportsDespiteExistingLiveRecords(t *testing.T) {
	scr, res := mkHistory(30, 1_780_000_000)
	r := &fakeRetriever{failOnPage: -1, scrobbles: scr}
	store := &fakeStore{}
	live := scrobble.PlayRecord{TrackID: "live-1", Title: "Live", PlayedAt: 1_790_000_000, Source: "scrobble", Counted: true}
	lv, _ := scrobble.MarshalPlay(live)
	store.Set(scrobble.PlayKey("alice", live.PlayedAt, "live-1"), []byte(lv))

	b := &Backfiller{Retriever: r, Resolver: res, Store: store}
	rr, err := b.Run("alice")
	if err != nil || !rr.Done || rr.Seeded != 30 {
		t.Fatalf("res=%+v err=%v, want done with 30 seeded", rr, err)
	}
	if len(store.List2("play:alice:")) != 31 {
		t.Fatalf("want 30 backfilled + 1 live")
	}
	if st, ok := b.LoadState("alice"); !ok || !st.Done {
		t.Fatalf("marker not done: %+v", st)
	}
	// Done marker: later runs do nothing.
	rr, _ = b.Run("alice")
	if !rr.Done || rr.Seeded != 0 {
		t.Fatalf("rerun after done: %+v", rr)
	}
}

func (f *fakeStore) List2(prefix string) []string { l, _ := f.List(prefix); return l }

// A time-bounded run persists its cursor and the next run resumes; 15k+ completes across runs.
func TestBackfill_ResumesFromCursorAcrossRuns(t *testing.T) {
	scr, res := mkHistory(15500, 1_780_000_000)
	r := &fakeRetriever{failOnPage: -1, scrobbles: scr}
	store := &fakeStore{}
	// Fake clock: every Now() call advances 1ms; a 4s budget allows ~4000 ticks.
	var tick time.Time = time.Unix(1_800_000_000, 0)
	clock := func() time.Time { tick = tick.Add(time.Millisecond); return tick }
	b := &Backfiller{Retriever: r, Resolver: res, Store: store, PageSize: 500, MaxDuration: 4 * time.Second, Now: clock}

	runs, total := 0, 0
	for {
		runs++
		rr, err := b.Run("alice")
		if err != nil {
			t.Fatal(err)
		}
		total += rr.Seeded
		st, _ := b.LoadState("alice")
		if !rr.Done && st.Cursor == 0 {
			t.Fatal("cursor not persisted")
		}
		if rr.Done {
			break
		}
		if runs > 20 {
			t.Fatal("did not converge")
		}
	}
	if runs < 2 || runs > 6 {
		t.Fatalf("runs = %d, want a few (2..6)", runs)
	}
	if total != 15500 || len(store.List2("play:alice:")) != 15500 {
		// keys collapse only if same track+minute; ids rotate over 50 tracks at 10 min spacing: unique
		t.Fatalf("total seeded %d, keys %d, want 15500", total, len(store.List2("play:alice:")))
	}
}

func TestBackfill_ResumeAfterErrorNoSkip(t *testing.T) {
	scr, res := mkHistory(1000, 1_780_000_000)
	r := &fakeRetriever{failOnPage: 1, scrobbles: scr} // 2nd GetScrobbles call fails
	store := &fakeStore{}
	b := &Backfiller{Retriever: r, Resolver: res, Store: store, PageSize: 400}
	if _, err := b.Run("alice"); err == nil {
		t.Fatal("want error")
	}
	st, _ := b.LoadState("alice")
	if st.Cursor != 400 || st.Done {
		t.Fatalf("state after failure %+v, want cursor 400 not done", st)
	}
	rr, err := b.Run("alice")
	if err != nil || !rr.Done || len(store.List2("play:alice:")) != 1000 {
		t.Fatalf("resume: %+v err=%v keys=%d", rr, err, len(store.List2("play:alice:")))
	}
}

func TestBackfill_NeverOverwritesLiveRecord(t *testing.T) {
	scr, res := mkHistory(5, 1_780_000_000)
	r := &fakeRetriever{failOnPage: -1, scrobbles: scr}
	store := &fakeStore{}
	for _, src := range []string{"scrobble", "report"} {
		store.data = nil
		pm := int64(123456)
		live := scrobble.PlayRecord{TrackID: "mf-0", Title: "Rich", PlayerName: "web", Genre: "Rock", PlayedMs: &pm,
			PlayedAt: scr[0].SubmissionTime + 20, Source: src, Counted: true, ArtworkThumb: "AAAA"}
		lv, _ := scrobble.MarshalPlay(live)
		k := scrobble.PlayKey("alice", scr[0].SubmissionTime, "mf-0")
		store.Set(k, []byte(lv))
		b := &Backfiller{Retriever: r, Resolver: res, Store: store}
		rr, err := b.Run("alice")
		if err != nil || rr.Seeded != 4 || rr.Existing != 1 {
			t.Fatalf("%s: %+v err=%v", src, rr, err)
		}
		if string(store.data[k]) != lv {
			t.Fatalf("%s: live record changed", src)
		}
		if rr.MinAdded != scr[1].SubmissionTime {
			t.Fatalf("MinAdded = %d, want %d", rr.MinAdded, scr[1].SubmissionTime)
		}
	}
}

func TestBackfill_RespectsRetentionAndPassesRange(t *testing.T) {
	scr, res := mkHistory(3, 1_780_000_000)
	var gotFrom, gotTo *int64
	r := &rangeSpy{fakeRetriever: &fakeRetriever{failOnPage: -1, scrobbles: scr}, from: &gotFrom, to: &gotTo}
	store := &fakeStore{}
	now := time.Unix(1_790_000_000, 0)
	b := &Backfiller{Retriever: r, Resolver: res, Store: store, MinTimestamp: 1_780_000_500, Now: func() time.Time { return now }}
	if _, err := b.Run("alice"); err != nil {
		t.Fatal(err)
	}
	if gotFrom == nil || *gotFrom != 1_780_000_500 || gotTo == nil || *gotTo != 1_790_000_000 {
		t.Fatalf("range = %v..%v, want retention-cutoff..start", gotFrom, gotTo)
	}
}

type rangeSpy struct {
	*fakeRetriever
	from, to **int64
}

func (s *rangeSpy) GetScrobbles(u string, o ScrobbleOptions) ([]ScrobbleRef, *ScrobbleOptions, error) {
	*s.from, *s.to = o.FromTimestamp, o.ToTimestamp
	return s.fakeRetriever.GetScrobbles(u, o)
}

// KV budget: keep the newest scrobbles that fit, skip the oldest.
func TestBackfill_KVBudgetKeepsNewest(t *testing.T) {
	scr, res := mkHistory(100, 1_780_000_000)
	r := &fakeRetriever{failOnPage: -1, scrobbles: scr}
	store := &fakeStore{}
	b := &Backfiller{Retriever: r, Resolver: res, Store: store,
		StorageUsed:    func() (int64, error) { return 1000, nil },
		StorageCeiling: 1000 + 40*EstimatedRecordBytes}
	rr, err := b.Run("alice")
	if err != nil || !rr.Done || rr.Seeded != 40 || rr.Skipped != 60 {
		t.Fatalf("%+v err=%v, want 40 seeded / 60 skipped", rr, err)
	}
	if _, ok := store.data[scrobble.PlayKey("alice", scr[99].SubmissionTime, scr[99].MediaFileID)]; !ok {
		t.Fatal("newest scrobble missing")
	}
	if _, ok := store.data[scrobble.PlayKey("alice", scr[0].SubmissionTime, scr[0].MediaFileID)]; ok {
		t.Fatal("oldest scrobble should have been skipped")
	}
}

// KV size accounting: the estimate must cover a real worst-ish backfilled record, and 20k fit with margin.
func TestRecordSizeEstimate(t *testing.T) {
	rec := scrobble.PlayRecord{TrackID: "9f4b7c2e1d3a4b5c8e6f7a8b9c0d1e2f", Title: "A Fairly Long Track Title (Remastered 2011)",
		Album: "An Album Name That Is Also Quite Long", Artist: "Some Artist Name", DurationSec: 241.5, Counted: true,
		PlayedAt: 1_780_000_000, Source: "backfill"}
	v, _ := scrobble.MarshalPlay(rec)
	key := scrobble.PlayKey("Dave", rec.PlayedAt, rec.TrackID)
	size := len(key) + len(v)
	t.Logf("backfilled record: key %d + value %d = %d bytes (estimate %d)", len(key), len(v), size, EstimatedRecordBytes)
	if size > EstimatedRecordBytes {
		t.Fatalf("record is %d bytes, exceeds EstimatedRecordBytes %d", size, EstimatedRecordBytes)
	}
	if 20000*EstimatedRecordBytes > 16*1024*1024*6/10 {
		t.Fatalf("20k records would exceed the 60%% backfill ceiling")
	}
	_ = strings.TrimSpace
}

func TestBackfill_NoHistoryMarksDone(t *testing.T) {
	b := &Backfiller{Retriever: &fakeRetriever{failOnPage: -1}, Resolver: &fakeResolver{}, Store: &fakeStore{}}
	rr, err := b.Run("alice")
	if err != nil || !rr.Done {
		t.Fatalf("%+v %v", rr, err)
	}
}
