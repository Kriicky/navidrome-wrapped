// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package push

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"

	"navidrome-wrapped/plugin/internal/scrobble"
)

type fakeKV map[string][]byte

func (f fakeKV) Get(k string) ([]byte, bool, error) { v, ok := f[k]; return v, ok, nil }
func (f fakeKV) Set(k string, v []byte) error       { f[k] = v; return nil }

type served struct {
	URL   string
	Auth  string
	Count int
	Raw   string
}

// fakeService installs an httpSend answering status for every call and records the requests.
func fakeService(t *testing.T, status int, body string) *[]served {
	t.Helper()
	orig := httpSend
	t.Cleanup(func() { httpSend = orig })
	var got []served
	httpSend = func(r ndhost.HTTPRequest) (*ndhost.HTTPResponse, error) {
		var b struct {
			Events []json.RawMessage `json:"events"`
		}
		if err := json.Unmarshal(r.Body, &b); err != nil {
			t.Errorf("batch body is not valid JSON: %v", err)
		}
		got = append(got, served{r.URL, r.Headers["Authorization"], len(b.Events), string(r.Body)})
		return &ndhost.HTTPResponse{StatusCode: int32(status), Body: []byte(body)}, nil
	}
	return &got
}

func recs(n int, start int64, step int64) []scrobble.PlayRecord {
	out := make([]scrobble.PlayRecord, n)
	for i := range out {
		out[i] = scrobble.PlayRecord{TrackID: fmt.Sprintf("t%d", i), Title: "T", Counted: true,
			PlayedAt: start + int64(i)*step, Source: "backfill", ArtworkThumb: "AAAA"}
	}
	return out
}

func clock() func() time.Time { t := time.Unix(1_800_000_000, 0); return func() time.Time { return t } }

func TestEventPayloadMatchesLivePath(t *testing.T) {
	// The live path (Event) and the batch path must send byte-identical event objects.
	var live string
	orig := httpSend
	defer func() { httpSend = orig }()
	httpSend = func(r ndhost.HTTPRequest) (*ndhost.HTTPResponse, error) {
		live = string(r.Body)
		return &ndhost.HTTPResponse{StatusCode: 200}, nil
	}
	rec := scrobble.PlayRecord{TrackID: "t1", Title: "x", Artists: []scrobble.ArtistRef{{ID: "a", Name: "A"}}, PlayedAt: 5}
	if err := Event("http://127.0.0.1:1", "", "al\"ice", rec); err != nil {
		t.Fatal(err)
	}
	p, err := EventPayload("al\"ice", rec)
	if err != nil || p != live {
		t.Errorf("EventPayload = %s (%v), live = %s", p, err, live)
	}
}

func TestPushHistoryAscendingBatchesAndWatermark(t *testing.T) {
	got := fakeService(t, 200, `{"ok":true,"accepted":1,"duplicates":0,"rejected":0}`)
	kv := fakeKV{}
	rs := recs(1200, 1000, 10)
	// shuffle-ish: reverse so the push must sort ascending
	for i, j := 0, len(rs)-1; i < j; i, j = i+1, j-1 {
		rs[i], rs[j] = rs[j], rs[i]
	}
	st, err := PushHistory(kv, "http://wrapped.local:8787", "tok", "alice", rs, clock())
	if err != nil || st.More || st.Batches != 3 || st.Sent != 1200 {
		t.Fatalf("st=%+v err=%v", st, err)
	}
	if (*got)[0].URL != "http://wrapped.local:8787/api/events" || (*got)[0].Auth != "Bearer tok" {
		t.Errorf("request = %+v", (*got)[0])
	}
	if (*got)[0].Count != 500 || (*got)[2].Count != 200 {
		t.Errorf("batch sizes %d,%d,%d", (*got)[0].Count, (*got)[1].Count, (*got)[2].Count)
	}
	if strings.Contains((*got)[0].Raw, "artworkThumb") {
		t.Error("artworkThumb must not be sent in batches")
	}
	if !strings.Contains((*got)[0].Raw, `"username":"alice"`) || !strings.Contains((*got)[0].Raw, `"playedAt":1000,`) {
		t.Errorf("first batch should start at the oldest play: %.200s", (*got)[0].Raw)
	}
	if string(kv[WatermarkKey("alice")]) != fmt.Sprint(1000+1199*10) {
		t.Errorf("watermark = %s", kv[WatermarkKey("alice")])
	}
	// Second run: everything acknowledged -> no requests at all.
	*got = nil
	st, err = PushHistory(kv, "http://wrapped.local:8787", "tok", "alice", rs, clock())
	if err != nil || st.Batches != 0 || len(*got) != 0 {
		t.Errorf("second run st=%+v err=%v reqs=%d", st, err, len(*got))
	}
}

func TestPushHistoryCapResumesNextRun(t *testing.T) {
	got := fakeService(t, 200, `{}`)
	kv := fakeKV{}
	rs := recs(MaxBatchEvents*MaxBatchesPerRun+700, 1000, 1)
	st, err := PushHistory(kv, "http://127.0.0.1:1", "", "bob", rs, clock())
	if err != nil || !st.More || st.Batches != MaxBatchesPerRun {
		t.Fatalf("st=%+v err=%v", st, err)
	}
	if string(kv[WatermarkKey("bob")]) != fmt.Sprint(1000+MaxBatchEvents*MaxBatchesPerRun-1) {
		t.Errorf("watermark after cap = %s", kv[WatermarkKey("bob")])
	}
	*got = nil
	st, err = PushHistory(kv, "http://127.0.0.1:1", "", "bob", rs, clock())
	if err != nil || st.More || st.Sent != 700 {
		t.Errorf("resume st=%+v err=%v", st, err)
	}
}

func TestPushHistoryFailureDoesNotAdvance(t *testing.T) {
	fakeService(t, 500, ``)
	kv := fakeKV{WatermarkKey("a"): []byte("1500")}
	rs := recs(10, 1000, 100) // playedAt 1000..1900; only >1500 is pending
	st, err := PushHistory(kv, "http://127.0.0.1:1", "", "a", rs, clock())
	if err == nil || !st.More {
		t.Fatalf("expected error, st=%+v err=%v", st, err)
	}
	if string(kv[WatermarkKey("a")]) != "1500" {
		t.Errorf("watermark moved on failure: %s", kv[WatermarkKey("a")])
	}
}

func TestPushHistory404IsSkippedNotFailed(t *testing.T) {
	fakeService(t, 404, `Not found`)
	kv := fakeKV{}
	st, err := PushHistory(kv, "http://127.0.0.1:1", "", "a", recs(5, 1000, 1), clock())
	if err != nil || !st.Unsupported || st.More {
		t.Fatalf("st=%+v err=%v", st, err)
	}
	if _, ok := kv[WatermarkKey("a")]; ok {
		t.Error("watermark must not be written when nothing was acknowledged")
	}
}

func TestWatermarkNeverMovesBackward(t *testing.T) {
	kv := fakeKV{WatermarkKey("a"): []byte("9000")}
	if err := advanceWatermark(kv, "a", 5000); err != nil || string(kv[WatermarkKey("a")]) != "9000" {
		t.Errorf("regressed: %s %v", kv[WatermarkKey("a")], err)
	}
	if err := advanceWatermark(kv, "a", 9500); err != nil || string(kv[WatermarkKey("a")]) != "9500" {
		t.Errorf("did not advance: %s %v", kv[WatermarkKey("a")], err)
	}
}

func TestBatchNeverSplitsEqualPlayedAt(t *testing.T) {
	// 600 plays all at distinct seconds except a run of 5 straddling the 500 cut.
	rs := recs(600, 1000, 1)
	for i := 498; i < 503; i++ {
		rs[i].PlayedAt = 5000
	}
	for i := 503; i < 600; i++ {
		rs[i].PlayedAt = 5000 + int64(i)
	}
	n, p := nextBatch("a", rs)
	if n != 498 || len(p) != 498 {
		t.Errorf("cut at %d, want 498 (before the equal run)", n)
	}
	// A run longer than a whole batch is kept together rather than looping forever.
	all := recs(700, 1000, 0)
	n, _ = nextBatch("a", all)
	if n != MaxBatchEvents {
		t.Errorf("single-run batch = %d", n)
	}
}

func TestBatchByteCap(t *testing.T) {
	rs := recs(400, 1000, 1)
	for i := range rs {
		rs[i].Title = strings.Repeat("x", 4000)
	}
	n, p := nextBatch("a", rs)
	total := 0
	for _, s := range p {
		total += len(s) + 1
	}
	if n >= MaxBatchEvents || total > MaxBatchBytes {
		t.Errorf("n=%d total=%d: byte cap not applied", n, total)
	}
}

func TestLowerWatermarkAfterBackfill(t *testing.T) {
	kv := fakeKV{WatermarkKey("a"): []byte("9000")}
	if err := LowerWatermark(kv, "a", 5000); err != nil {
		t.Fatal(err)
	}
	if got := readWatermark(kv, "a"); got != 4999 {
		t.Fatalf("watermark = %d, want 4999", got)
	}
	// Never raises, no-op when already lower or unset.
	_ = LowerWatermark(kv, "a", 8000)
	if got := readWatermark(kv, "a"); got != 4999 {
		t.Fatalf("watermark raised to %d", got)
	}
	_ = LowerWatermark(kv, "b", 100)
	if _, ok := kv[WatermarkKey("b")]; ok {
		t.Fatal("unset watermark should stay unset")
	}
}

// End to end: backfilled older records get pushed even though the watermark was past them.
func TestLoweredWatermarkPushesOlderRecords(t *testing.T) {
	fakeService(t, 200, `{"ok":true,"accepted":2,"duplicates":0,"rejected":0}`)
	kv := fakeKV{WatermarkKey("a"): []byte("9000")}
	rs := []scrobble.PlayRecord{
		{TrackID: "t1", Title: "x", PlayedAt: 5000, Counted: true, Source: "backfill"},
		{TrackID: "t2", Title: "y", PlayedAt: 9000, Counted: true, Source: "scrobble"},
	}
	st, _ := PushHistory(kv, "http://wrapped.local:8787", "", "a", rs, clock())
	if st.Sent != 0 {
		t.Fatalf("sent %d before lowering, want 0", st.Sent)
	}
	_ = LowerWatermark(kv, "a", 5000)
	st, err := PushHistory(kv, "http://wrapped.local:8787", "", "a", rs, clock())
	if err != nil || st.Sent != 2 {
		t.Fatalf("sent %d err %v, want 2", st.Sent, err)
	}
}
