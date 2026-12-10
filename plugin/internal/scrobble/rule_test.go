// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package scrobble

import (
	"strings"
	"testing"
)

func TestCounted(t *testing.T) {
	tests := []struct {
		name        string
		positionMs  int64
		durationSec float32
		want        bool
	}{
		// Standard case: 50% rule applies
		{"under 50%", 90_000, 240, false},   // 90s of 240s = 37.5% < 50% (threshold 120s)
		{"exactly 50%", 120_000, 240, true}, // 120s of 240s = 50% = threshold
		{"over 50%", 180_000, 240, true},    // 180s of 240s = 75% > 50%

		// 4-minute cap: tracks > 8 min cap at 240s
		{"long track under 4min", 200_000, 600, false}, // threshold = min(300s, 240s) = 240s; 200s < 240s
		{"long track at 4min", 240_000, 600, true},     // 240s = 240s threshold
		{"long track over 4min", 300_000, 600, true},   // 300s > 240s threshold

		// Edge case: durationSec ≤ 0 → 4-min rule only (threshold = 240_000)
		{"zero duration, under 4min", 200_000, 0, false}, // 200s < 240s threshold
		{"zero duration, at 4min", 240_000, 0, true},     // 240s = 240s
		{"zero duration, over 4min", 300_000, 0, true},   // 300s > 240s
		{"negative duration, under 4min", 200_000, -10, false},
		{"negative duration, at 4min", 240_000, -10, true},

		// Short tracks: 50% rule wins
		{"6s track at 3s", 3_000, 6, true},  // 3s of 6s = 50% = threshold
		{"6s track at 2s", 2_000, 6, false}, // 2s of 6s = 33% < 50%
		{"1s track at 0s", 0, 1, false},     // threshold = 500ms; 0 < 500ms
		{"1s track at 1s", 1_000, 1, true},  // 1s of 1s = 100% > 50%

		// Boundary: exactly at threshold
		{"boundary 50%", 100_000, 200, true},           // 100s of 200s = 50% = threshold
		{"boundary 50% minus 1ms", 99_999, 200, false}, // 99.999s < 100s threshold

		// Zero position
		{"zero position", 0, 240, false}, // 0 < 120s threshold
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := Counted(tt.positionMs, tt.durationSec)
			if got != tt.want {
				t.Errorf("Counted(%d, %v) = %v, want %v",
					tt.positionMs, tt.durationSec, got, tt.want)
			}
		})
	}
}

func TestPlayKey(t *testing.T) {
	key := PlayKey("alice", 1767225600, "mf-123")
	want := "play:alice:29453760:mf-123" // 1767225600/60
	if key != want {
		t.Errorf("PlayKey() = %q, want %q", key, want)
	}
}

func TestPlayKeyMinuteBucket(t *testing.T) {
	base := int64(1767225600) // minute-aligned
	if PlayKey("a", base, "t") != PlayKey("a", base+59, "t") {
		t.Error("timestamps within the same minute must share a key")
	}
	if PlayKey("a", base, "t") == PlayKey("a", base+60, "t") {
		t.Error("timestamps in different minutes must differ")
	}
	if PlayKey("a", base, "t") == PlayKey("a", base, "u") {
		t.Error("different tracks must differ")
	}
}

func TestPlayPrefix(t *testing.T) {
	prefix := PlayPrefix("alice")
	want := "play:alice:"
	if prefix != want {
		t.Errorf("PlayPrefix() = %q, want %q", prefix, want)
	}
}

func TestSessionKey(t *testing.T) {
	key := SessionKey("alice", "player-xyz")
	want := "session:alice:player-xyz"
	if key != want {
		t.Errorf("SessionKey() = %q, want %q", key, want)
	}
}

func TestWrappedKey(t *testing.T) {
	key := WrappedKey("alice", "2026")
	want := "wrapped:alice:2026"
	if key != want {
		t.Errorf("WrappedKey() = %q, want %q", key, want)
	}
}

func TestStatsKey(t *testing.T) {
	key := StatsKey("alice", "2026")
	want := "stats:alice:2026"
	if key != want {
		t.Errorf("StatsKey() = %q, want %q", key, want)
	}
}

func TestMarshalUnmarshalPlay(t *testing.T) {
	playedMs := int64(95000)
	rec := PlayRecord{
		TrackID:     "mf-123",
		Title:       "Song",
		Album:       "Album",
		Artist:      "Artist",
		Artists:     []ArtistRef{{ID: "a1", Name: "Artist", MBID: "mbid-1"}},
		DurationSec: 180.5,
		PlayedMs:    &playedMs,
		Counted:     true,
		PlayedAt:    1767225600,
		PlayerName:  "Web",
		Source:      "scrobble",
	}

	jsonStr, err := MarshalPlay(rec)
	if err != nil {
		t.Fatalf("MarshalPlay() error = %v", err)
	}

	got, err := UnmarshalPlay(jsonStr)
	if err != nil {
		t.Fatalf("UnmarshalPlay() error = %v", err)
	}

	if got.TrackID != rec.TrackID {
		t.Errorf("TrackID = %q, want %q", got.TrackID, rec.TrackID)
	}
	if got.Title != rec.Title {
		t.Errorf("Title = %q, want %q", got.Title, rec.Title)
	}
	if got.PlayedMs == nil || *got.PlayedMs != *rec.PlayedMs {
		t.Errorf("PlayedMs = %v, want %v", got.PlayedMs, rec.PlayedMs)
	}
	if got.Counted != rec.Counted {
		t.Errorf("Counted = %v, want %v", got.Counted, rec.Counted)
	}
	if got.Source != rec.Source {
		t.Errorf("Source = %q, want %q", got.Source, rec.Source)
	}
}

func TestPlayKeyColonEscapeRoundTrip(t *testing.T) {
	for _, u := range []string{"alice", "alice:bob", "a%3Ab", "x:", ":"} {
		if got := UnescSeg(escSeg(u)); got != u {
			t.Errorf("roundtrip %q -> %q", u, got)
		}
	}
	// alice's prefix must not match alice:bob's keys.
	k := PlayKey("alice:bob", 6000, "t:1")
	if strings.HasPrefix(k, PlayPrefix("alice")) {
		t.Errorf("key %q matches alice prefix", k)
	}
	if !strings.HasPrefix(k, PlayPrefix("alice:bob")) {
		t.Errorf("key %q lacks own prefix", k)
	}
	if PlayKey("a%3Ab", 60, "t") == PlayKey("a:b", 60, "t") {
		t.Error("escape not injective")
	}
	seg, ok := PlayKeyTimeSeg(k, PlayPrefix("alice:bob"))
	if !ok || seg != 100 {
		t.Errorf("seg = %d ok=%v", seg, ok)
	}
}

func TestPlayKeyTimeSegSkipsNonNumeric(t *testing.T) {
	p := PlayPrefix("alice")
	for _, k := range []string{p + "bob:5:t", p + "12x:t", p + ":t", p + "nocolon", "play:other:1:t"} {
		if _, ok := PlayKeyTimeSeg(k, p); ok {
			t.Errorf("%q should be skipped", k)
		}
	}
}

func TestKeyTimeSecondsLegacy(t *testing.T) {
	if got := KeyTimeSeconds(1_700_000_000 / 60); got != 1_700_000_000/60*60 {
		t.Errorf("minute seg = %d", got)
	}
	if got := KeyTimeSeconds(1_700_000_000); got != 1_700_000_000 { // legacy seconds
		t.Errorf("legacy seg = %d", got)
	}
}

func TestPlayRecordNewFieldsOmitEmpty(t *testing.T) {
	s, _ := MarshalPlay(PlayRecord{TrackID: "t"})
	for _, k := range []string{"albumId", "albumTrackCount", "albumYear", "artworkThumb"} {
		if strings.Contains(s, k) {
			t.Errorf("empty record must omit %s: %s", k, s)
		}
	}
	s, _ = MarshalPlay(PlayRecord{TrackID: "t", AlbumID: "a1", AlbumTrackCount: 10, AlbumYear: 2001, ArtworkThumb: "QUJD"})
	for _, k := range []string{`"albumId":"a1"`, `"albumTrackCount":10`, `"albumYear":2001`, `"artworkThumb":"QUJD"`} {
		if !strings.Contains(s, k) {
			t.Errorf("missing %s in %s", k, s)
		}
	}
	old, err := UnmarshalPlay(`{"trackId":"t","title":"x"}`)
	if err != nil || old.AlbumID != "" || old.AlbumTrackCount != 0 {
		t.Errorf("old record parse: %+v %v", old, err)
	}
}
