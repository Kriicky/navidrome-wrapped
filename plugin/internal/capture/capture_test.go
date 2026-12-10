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

type fakeKV map[string][]byte

func setup(t *testing.T) (fakeKV, *[]string) {
	kv := fakeKV{}
	var pushed []string
	og, os_, op, osub, ol, oraw, ocg, ocs := kvGet, kvSet, pushEvent, subsonicCall, logWarn, subsonicRaw, cacheGet, cacheSet
	t.Cleanup(func() {
		kvGet, kvSet, pushEvent, subsonicCall, logWarn, subsonicRaw, cacheGet, cacheSet = og, os_, op, osub, ol, oraw, ocg, ocs
	})
	trackCache = map[string]trackMeta{}
	cache := map[string]string{}
	cacheGet = func(k string) (string, bool, error) { v, ok := cache[k]; return v, ok, nil }
	cacheSet = func(k, v string, _ int64) error { cache[k] = v; return nil }
	subsonicRaw = func(string) (string, []byte, error) { return "", nil, errors.New("no art") }
	kvGet = func(k string) ([]byte, bool, error) { v, ok := kv[k]; return v, ok, nil }
	kvSet = func(k string, v []byte) error { kv[k] = v; return nil }
	pushEvent = func(_, _, _ string, r scrobble.PlayRecord) error { pushed = append(pushed, r.Source); return nil }
	subsonicCall = func(string) (string, error) { return "", nil }
	logWarn = func(string) {}
	return kv, &pushed
}

func rec(src string, ts int64) scrobble.PlayRecord {
	return scrobble.PlayRecord{TrackID: "t1", PlayedAt: ts, Source: src}
}

func src(t *testing.T, kv fakeKV) string {
	if len(kv) != 1 {
		t.Fatalf("want 1 KV entry, got %d", len(kv))
	}
	for _, v := range kv {
		var r scrobble.PlayRecord
		if err := json.Unmarshal(v, &r); err != nil {
			t.Fatal(err)
		}
		return r.Source
	}
	return ""
}

func TestDedupReportOverwritesScrobble(t *testing.T) {
	kv, _ := setup(t)
	c := &Captor{User: "u"}
	c.capture("u", rec("scrobble", 1000))
	c.capture("u", rec("report", 1010))
	if s := src(t, kv); s != "report" {
		t.Errorf("source = %s, want report", s)
	}
}

func TestDedupScrobbleDoesNotOverwriteReport(t *testing.T) {
	kv, pushed := setup(t)
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	c.capture("u", rec("report", 1010))
	c.capture("u", rec("scrobble", 1000))
	if s := src(t, kv); s != "report" {
		t.Errorf("source = %s, want report", s)
	}
	if len(*pushed) != 1 {
		t.Errorf("pushed %v, want only the report", *pushed)
	}
}

func TestDifferentMinutesStaySeparate(t *testing.T) {
	kv, _ := setup(t)
	c := &Captor{User: "u"}
	c.capture("u", rec("scrobble", 1000))
	c.capture("u", rec("scrobble", 1000+120))
	if len(kv) != 2 {
		t.Errorf("want 2 entries, got %d", len(kv))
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

func TestPushBeforeKVAndSurvivesKVFailure(t *testing.T) {
	_, pushed := setup(t)
	kvSet = func(string, []byte) error { return errors.New("kvstore full") }
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	if err := c.capture("u", rec("report", 1000)); err == nil {
		t.Error("want KV error")
	}
	if len(*pushed) != 1 {
		t.Errorf("push must happen despite KV failure, pushed=%v", *pushed)
	}
}

func TestPushFailureReturnsRetryLater(t *testing.T) {
	kv, _ := setup(t)
	pushEvent = func(_, _, _ string, _ scrobble.PlayRecord) error { return errors.New("down") }
	c := &Captor{User: "u", PushEvents: true, ServiceURL: "http://x"}
	err := c.capture("u", rec("report", 1000))
	if !errors.Is(err, scrobbler.ScrobblerErrorRetryLater) {
		t.Errorf("err = %v, want retry_later", err)
	}
	if len(kv) != 1 {
		t.Error("KV write must still happen")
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
	kv, _ := setup(t)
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
	c := &Captor{User: "u"}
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
	for _, v := range kv {
		var r scrobble.PlayRecord
		json.Unmarshal(v, &r)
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
