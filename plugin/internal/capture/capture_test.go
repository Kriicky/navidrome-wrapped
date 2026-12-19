// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package capture

import (
	"errors"

	"encoding/json"
	"github.com/navidrome/navidrome/plugins/pdk/go/scrobbler"
	"strings"
	"testing"

	"navidrome-wrapped/plugin/internal/scrobble"
)

// fakeKV is an in-memory outbox.Store.
type fakeKV struct {
	m       map[string][]byte
	failSet bool
}

func (f *fakeKV) Get(k string) ([]byte, bool, error) { v, ok := f.m[k]; return v, ok, nil }
func (f *fakeKV) Set(k string, v []byte) error {
	if f.failSet {
		return errors.New("kvstore full")
	}
	f.m[k] = v
	return nil
}
func (f *fakeKV) Delete(k string) error { delete(f.m, k); return nil }
func (f *fakeKV) List(prefix string) ([]string, error) {
	var out []string
	for k := range f.m {
		if strings.HasPrefix(k, prefix) {
			out = append(out, k)
		}
	}
	return out, nil
}
func (f *fakeKV) GetMany(keys []string) (map[string][]byte, error) {
	out := map[string][]byte{}
	for _, k := range keys {
		if v, ok := f.m[k]; ok {
			out[k] = v
		}
	}
	return out, nil
}

// setup stubs every host seam. The returned fakeKV is the outbox store; pushed collects the sources of
// the records pushed to the service (push succeeds by default).
func setup(t *testing.T) (*fakeKV, *[]string) {
	kv := &fakeKV{m: map[string][]byte{}}
	var pushed []string
	os_, op, osub, ol, oraw, ocg, ocs := outboxStore, pushEvent, subsonicCall, logWarn, subsonicRaw, cacheGet, cacheSet
	t.Cleanup(func() {
		outboxStore, pushEvent, subsonicCall, logWarn, subsonicRaw, cacheGet, cacheSet = os_, op, osub, ol, oraw, ocg, ocs
	})
	trackCache = map[string]trackMeta{}
	cache := map[string]string{}
	cacheGet = func(k string) (string, bool, error) { v, ok := cache[k]; return v, ok, nil }
	cacheSet = func(k, v string, _ int64) error { cache[k] = v; return nil }
	subsonicRaw = func(string) (string, []byte, error) { return "", nil, errors.New("no art") }
	outboxStore = kv
	pushEvent = func(_, _, _ string, r scrobble.PlayRecord) error { pushed = append(pushed, r.Source); return nil }
	subsonicCall = func(string) (string, error) { return "", nil }
	logWarn = func(string) {}
	return kv, &pushed
}

func rec(src string, ts int64) scrobble.PlayRecord {
	return scrobble.PlayRecord{TrackID: "t1", PlayedAt: ts, Source: src}
}

func failPush(t *testing.T) {
	pushEvent = func(_, _, _ string, _ scrobble.PlayRecord) error { return errors.New("down") }
}

// A successful push stores nothing in the KVStore: events.jsonl on the service is the only copy.
func TestPushSuccessStoresNothingInKV(t *testing.T) {
	kv, pushed := setup(t)
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	if err := c.capture("u", rec("scrobble", 1000)); err != nil {
		t.Fatal(err)
	}
	if len(*pushed) != 1 {
		t.Errorf("pushed %v, want 1", *pushed)
	}
	if len(kv.m) != 0 {
		t.Errorf("KV must stay empty after a successful push, got %v", kv.m)
	}
}

// Both halves of one play (scrobble + report, same minute) are pushed: the service keeps the report.
func TestScrobbleAndReportBothPushed(t *testing.T) {
	kv, pushed := setup(t)
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	c.capture("u", rec("report", 1010))
	c.capture("u", rec("scrobble", 1000))
	if len(*pushed) != 2 || len(kv.m) != 0 {
		t.Errorf("pushed=%v kv=%d, want 2 pushes and an empty KV", *pushed, len(kv.m))
	}
}

// A failed push parks the play in the outbox and reports success (Navidrome must not retry or discard it).
func TestPushFailureQueuesInOutboxAndSucceeds(t *testing.T) {
	kv, _ := setup(t)
	failPush(t)
	queued := 0
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x", OnQueued: func() { queued++ }}
	if err := c.capture("u", rec("report", 1000)); err != nil {
		t.Errorf("err = %v, want nil (the outbox owns the retry)", err)
	}
	if queued != 1 {
		t.Errorf("OnQueued called %d times, want 1", queued)
	}
	if len(kv.m) != 1 {
		t.Fatalf("want 1 outbox entry, got %v", kv.m)
	}
	for k, v := range kv.m {
		if !strings.HasPrefix(k, "outbox:u:") {
			t.Errorf("key = %q", k)
		}
		var r scrobble.PlayRecord
		if err := json.Unmarshal(v, &r); err != nil || r.Source != "report" || r.TrackID != "t1" {
			t.Errorf("stored %s (%v)", v, err)
		}
	}
}

func TestOutboxDropsThumbnail(t *testing.T) {
	kv, _ := setup(t)
	failPush(t)
	r := rec("scrobble", 1000)
	r.ArtworkThumb = strings.Repeat("A", 20000)
	if err := (&Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}).capture("u", r); err != nil {
		t.Fatal(err)
	}
	for _, v := range kv.m {
		if len(v) > 1000 {
			t.Errorf("outbox entry is %d bytes: the thumbnail must not be queued", len(v))
		}
	}
}

// Queue and outbox both failing is the only retry_later case.
func TestOutboxFailureReturnsRetryLater(t *testing.T) {
	kv, _ := setup(t)
	failPush(t)
	kv.failSet = true
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	if err := c.capture("u", rec("report", 1000)); !errors.Is(err, scrobbler.ScrobblerErrorRetryLater) {
		t.Errorf("err = %v, want retry_later", err)
	}
}

// A queued report is not replaced by a later scrobble of the same minute; two minutes stay separate.
func TestOutboxDedup(t *testing.T) {
	kv, _ := setup(t)
	failPush(t)
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	c.capture("u", rec("report", 1010))
	c.capture("u", rec("scrobble", 1000))
	if len(kv.m) != 1 {
		t.Fatalf("want 1 entry, got %d", len(kv.m))
	}
	for _, v := range kv.m {
		var r scrobble.PlayRecord
		json.Unmarshal(v, &r)
		if r.Source != "report" {
			t.Errorf("source = %s, want report", r.Source)
		}
	}
	c.capture("u", rec("scrobble", 1000+120))
	if len(kv.m) != 2 {
		t.Errorf("want 2 entries, got %d", len(kv.m))
	}
}

func TestPushDisabledStoresNothing(t *testing.T) {
	kv, pushed := setup(t)
	failPush(t)
	c := &Captor{User: "u", PushEvents: false, ServiceURL: "http://x"}
	if err := c.capture("u", rec("scrobble", 1000)); err != nil || len(*pushed) != 0 || len(kv.m) != 0 {
		t.Errorf("err=%v pushed=%v kv=%d, want a quiet no-op", err, *pushed, len(kv.m))
	}
}

func TestLookupGenreEscapesQuery(t *testing.T) {
	setup(t)
	trackCache = map[string]trackMeta{}
	var got string
	subsonicCall = func(u string) (string, error) { got = u; return "", nil }
	lookupGenre("a&b=c", "id&x=1")
	if strings.Contains(got, "id&x=1") || strings.Contains(got, "a&b=c") || !strings.Contains(got, "id%26x%3D1") {
		t.Errorf("query not escaped: %s", got)
	}
}

func TestTokenPassedToPush(t *testing.T) {
	setup(t)
	var tok string
	pushEvent = func(_, token, _ string, _ scrobble.PlayRecord) error { tok = token; return nil }
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x", Token: "abc"}
	c.capture("u", rec("report", 1000))
	if tok != "abc" {
		t.Errorf("token = %q", tok)
	}
}

const songJSON = `{"subsonic-response":{"song":{"genre":"Rock","albumId":"al1","year":1999}}}`
const albumJSON = `{"subsonic-response":{"album":{"songCount":12,"year":1998}}}`

func TestEnrichPopulatesAndCachesAlbum(t *testing.T) {
	setup(t)
	var got []scrobble.PlayRecord
	pushEvent = func(_, _, _ string, r scrobble.PlayRecord) error { got = append(got, r); return nil }
	calls := map[string]int{}
	subsonicCall = func(u string) (string, error) {
		calls[strings.SplitN(u, "?", 2)[0]]++
		if strings.HasPrefix(u, "getSong") {
			return songJSON, nil
		}
		return albumJSON, nil
	}
	subsonicRaw = func(u string) (string, []byte, error) {
		calls["getCoverArt"]++
		if !strings.Contains(u, "size=160") {
			t.Errorf("thumb uri lacks size=160: %s", u)
		}
		return "image/jpeg", []byte{0xff, 0xd8, 0xff, 0xe0}, nil
	}
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	for i, id := range []string{"t1", "t2"} { // two tracks, same album
		subsonicCall2 := subsonicCall
		subsonicCall = func(u string) (string, error) { return subsonicCall2(strings.Replace(u, "id=t2", "id=t1", 1)) }
		if err := c.CaptureScrobble(scrobbler.ScrobbleRequest{Track: scrobbler.TrackInfo{ID: id}, Timestamp: int64(1000 + i*120)}); err != nil {
			t.Fatal(err)
		}
	}
	if calls["getAlbum"] != 1 || calls["getCoverArt"] != 1 {
		t.Errorf("album should be resolved once: %v", calls)
	}
	if len(got) != 2 {
		t.Fatalf("pushed %d records, want 2", len(got))
	}
	for _, r := range got {
		if r.AlbumID != "al1" || r.AlbumTrackCount != 12 || r.AlbumYear != 1999 || r.ArtworkThumb != "/9j/4A==" {
			t.Errorf("bad record: %+v", r)
		}
	}
}

func TestEnrichFailureLeavesEmpty(t *testing.T) {
	setup(t)
	subsonicCall = func(string) (string, error) { return "", errors.New("down") }
	r := scrobble.PlayRecord{AlbumID: "x"}
	(&Captor{User: "u"}).enrichAlbum(&r)
	if r.AlbumTrackCount != 0 || r.AlbumYear != 0 || r.ArtworkThumb != "" {
		t.Errorf("want empty, got %+v", r)
	}
}

func TestThumbRejectsOversizedAndNonImage(t *testing.T) {
	setup(t)
	subsonicRaw = func(string) (string, []byte, error) { return "image/jpeg", make([]byte, maxThumbBytes+1), nil }
	if fetchThumb("u", "a") != "" {
		t.Error("oversized thumb accepted")
	}
	subsonicRaw = func(string) (string, []byte, error) { return "application/json", []byte("{}"), nil }
	if fetchThumb("u", "a") != "" {
		t.Error("non-image accepted")
	}
}

// Round 3: an "image/*" Content-Type is not enough; the bytes must be JPEG or PNG
// (the service drops anything else, so pushing SVG/HTML/garbage is pointless and risky).
func TestThumbRequiresJPEGOrPNGMagic(t *testing.T) {
	setup(t)
	cases := []struct {
		name, ct string
		data     []byte
		want     bool
	}{
		{"jpeg", "image/jpeg", []byte{0xff, 0xd8, 0xff, 0xe0, 1}, true},
		{"png", "image/png", []byte("\x89PNG\r\n\x1a\nxxxx"), true},
		{"svg labelled image", "image/svg+xml", []byte("<svg onload=alert(1)/>"), false},
		{"html labelled jpeg", "image/jpeg", []byte("<html><script>1</script>"), false},
		{"gif", "image/gif", []byte("GIF89a...."), false},
		{"truncated png magic", "image/png", []byte("\x89PNG"), false},
	}
	for _, c := range cases {
		c := c
		subsonicRaw = func(string) (string, []byte, error) { return c.ct, c.data, nil }
		if got := fetchThumb("u", "a") != ""; got != c.want {
			t.Errorf("%s: accepted=%v want %v", c.name, got, c.want)
		}
	}
}
