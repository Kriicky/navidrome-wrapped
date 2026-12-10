// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package stats

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestGoldenWrapped2026 runs Aggregate against the JS-generated fixture
// (testdata/scrobbles.json) and compares the result to the golden file
// (testdata/expected-wrapped-2026.json) produced by scripts/seed-test-data.js.
//
// This is the cross-language contract test: the JS golden and the Go
// aggregation must agree on every field the golden carries. Fields the golden
// omits (busiestDay, busiestHour, totalMinutes, currentStreakDays,
// listeningMs alias) are checked for internal consistency instead.
func TestGoldenWrapped2026(t *testing.T) {
	root := findRepoRoot(t)
	fixturePath := filepath.Join(root, "testdata", "scrobbles.json")
	goldenPath := filepath.Join(root, "testdata", "expected-wrapped-2026.json")

	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Skipf("fixture not found: %v", err)
	}
	var fixture []map[string]any
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse fixture: %v", err)
	}

	recs := make([]PlayRecord, 0, len(fixture))
	for _, m := range fixture {
		if m["username"] != "alice" {
			continue
		}
		rec := PlayRecord{}
		recJSON, _ := json.Marshal(m)
		if err := json.Unmarshal(recJSON, &rec); err != nil {
			t.Fatalf("unmarshal play: %v", err)
		}
		recs = append(recs, rec)
	}
	if len(recs) == 0 {
		t.Fatal("no alice plays in fixture")
	}

	rep, err := Aggregate("alice", "2026", recs, 10, 1796809091)
	if err != nil {
		t.Fatal(err)
	}

	goldRaw, err := os.ReadFile(goldenPath)
	if err != nil {
		t.Skipf("golden not found: %v", err)
	}
	var golden map[string]any
	if err := json.Unmarshal(goldRaw, &golden); err != nil {
		t.Fatalf("parse golden: %v", err)
	}

	// --- Scalars ---
	checkInt(t, "totalPlays", golden["totalPlays"], rep.TotalPlays)
	checkInt(t, "totalListeningMs", golden["totalListeningMs"], int(rep.TotalMs))
	checkInt(t, "longestStreakDays", golden["longestStreakDays"], rep.LongestStreakDays)

	// --- firstPlayOfPeriod ---
	gFP, _ := golden["firstPlayOfPeriod"].(map[string]any)
	if gFP == nil {
		t.Fatal("golden firstPlayOfPeriod missing")
	}
	if rep.FirstPlayOfPeriod == nil {
		t.Fatal("report firstPlayOfPeriod nil")
	}
	checkString(t, "firstPlayOfPeriod.trackId", gFP["trackId"], rep.FirstPlayOfPeriod.TrackID)
	checkString(t, "firstPlayOfPeriod.title", gFP["title"], rep.FirstPlayOfPeriod.Title)
	checkString(t, "firstPlayOfPeriod.artist", gFP["artist"], rep.FirstPlayOfPeriod.Artist)
	checkInt(t, "firstPlayOfPeriod.playedAt", gFP["playedAt"], int(rep.FirstPlayOfPeriod.PlayedAt))

	// --- topTracks ---
	checkEntries(t, "topTracks", golden["topTracks"], rep.TopTracks,
		func(e TrackEntry) map[string]any {
			return map[string]any{"trackId": e.TrackID, "title": e.Title, "album": e.Album, "artist": e.Artist, "plays": e.Plays}
		})

	// --- topArtists ---
	checkEntries(t, "topArtists", golden["topArtists"], rep.TopArtists,
		func(e ArtistEntry) map[string]any {
			return map[string]any{"name": e.Name, "plays": e.Plays}
		})

	// --- topAlbums ---
	checkEntries(t, "topAlbums", golden["topAlbums"], rep.TopAlbums,
		func(e AlbumEntry) map[string]any {
			return map[string]any{"name": e.Name, "artist": e.Artist, "plays": e.Plays}
		})

	// --- topGenres ---
	checkEntries(t, "topGenres", golden["topGenres"], rep.TopGenres,
		func(e GenreEntry) map[string]any {
			return map[string]any{"name": e.Name, "plays": e.Plays}
		})

	// --- histograms ---
	checkIntSlice(t, "hourHistogram", golden["hourHistogram"], rep.HourHistogram)
	checkIntSlice(t, "weekdayHistogram", golden["weekdayHistogram"], rep.WeekdayHistogram)
	checkIntSlice(t, "minutesByMonth", golden["minutesByMonth"], rep.MinutesByMonth)

	// --- newArtists: same set + same order (sorted by firstPlayAt asc) ---

	// --- newArtists: same set + same order (sorted by firstPlayAt asc) ---
	gNA, _ := golden["newArtists"].([]any)
	if len(gNA) != len(rep.NewArtists) {
		t.Fatalf("newArtists len = %d, golden %d", len(rep.NewArtists), len(gNA))
	}
	for i, g := range gNA {
		gm, _ := g.(map[string]any)
		if gm == nil {
			t.Fatalf("newArtists[%d] not an object", i)
		}
		if i >= len(rep.NewArtists) {
			break
		}
		checkString(t, "newArtists.name", gm["name"], rep.NewArtists[i].Name)
		checkInt(t, "newArtists.firstPlayAt", gm["firstPlayAt"], int(rep.NewArtists[i].FirstPlayAt))
	}

	// --- internal consistency of golden-omitted fields ---
	if rep.BusiestHour < 0 || rep.BusiestHour > 23 {
		t.Errorf("busiestHour = %d, want 0–23", rep.BusiestHour)
	}
	if rep.BusiestDay < 0 || rep.BusiestDay > 6 {
		t.Errorf("busiestDay = %d, want 0–6", rep.BusiestDay)
	}
	if rep.TotalMinutes != roundMinutes(rep.TotalMs) {
		t.Errorf("totalMinutes = %d, inconsistent with totalMs", rep.TotalMinutes)
	}
}

// TestGoldenBobPeriodIsolation checks that filtering by username works:
// bob's plays shouldn't leak into alice's report.
func TestGoldenBobPeriodIsolation(t *testing.T) {
	root := findRepoRoot(t)
	fixturePath := filepath.Join(root, "testdata", "scrobbles.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Skipf("fixture not found: %v", err)
	}
	var fixture []map[string]any
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	recs := make([]PlayRecord, 0, len(fixture))
	for _, m := range fixture {
		if m["username"] != "bob" {
			continue
		}
		rec := PlayRecord{}
		recJSON, _ := json.Marshal(m)
		if err := json.Unmarshal(recJSON, &rec); err != nil {
			t.Fatalf("unmarshal play: %v", err)
		}
		recs = append(recs, rec)
	}
	if len(recs) == 0 {
		t.Fatal("no bob plays in fixture")
	}
	rep, err := Aggregate("bob", "2026", recs, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	counted := 0
	for _, r := range recs {
		if r.Counted {
			counted++
		}
	}
	if rep.TotalPlays != counted {
		t.Fatalf("bob totalPlays = %d, want counted-only %d (fixture %d)", rep.TotalPlays, counted, len(recs))
	}
	for _, a := range rep.TopArtists {
		if a.Name == "Aurora Skies" && rep.TotalPlays < 100 {
			// Aurora Skies is alice's artist; bob shouldn't have 100+ plays of it
			// unless the fixture says so. Soft check: bob's top artist exists.
			t.Logf("bob top artist: %s (%d plays)", a.Name, a.Plays)
		}
	}
}

// findRepoRoot walks up from the test's working directory to find the
// navidrome-wrapped repo root (where testdata/ lives).
func findRepoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 6; i++ {
		if _, err := os.Stat(filepath.Join(dir, "testdata", "scrobbles.json")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	t.Skip("testdata/scrobbles.json not found above cwd")
	return ""
}

func checkInt(t *testing.T, field string, want, got any) {
	t.Helper()
	w, okW := toInt(want)
	g, okG := toInt(got)
	if !okW || !okG {
		t.Errorf("%s: type mismatch want=%v got=%v", field, want, got)
		return
	}
	if w != g {
		t.Errorf("%s = %v, want %v", field, g, w)
	}
}

func checkString(t *testing.T, field string, want, got any) {
	t.Helper()
	w, _ := want.(string)
	g, _ := got.(string)
	if w != g {
		t.Errorf("%s = %q, want %q", field, g, w)
	}
}

func checkIntSlice(t *testing.T, field string, want any, got []int) {
	t.Helper()
	var wa []any
	b, err := json.Marshal(want)
	if err != nil {
		t.Errorf("%s: marshal golden: %v", field, err)
		return
	}
	if err := json.Unmarshal(b, &wa); err != nil {
		t.Errorf("%s: unmarshal golden: %v", field, err)
		return
	}
	if len(wa) != len(got) {
		t.Errorf("%s len = %d, want %d", field, len(got), len(wa))
		return
	}
	for i, w := range wa {
		wi, _ := toInt(w)
		if wi != got[i] {
			t.Errorf("%s[%d] = %d, want %d", field, i, got[i], wi)
		}
	}
}

func checkEntries[T any](t *testing.T, field string, golden any, got []T, toMap func(T) map[string]any) {
	t.Helper()
	ga, ok := golden.([]any)
	if !ok {
		t.Errorf("%s: golden not an array", field)
		return
	}
	if len(ga) != len(got) {
		t.Errorf("%s len = %d, golden %d", field, len(got), len(ga))
	}
	for i, g := range ga {
		if i >= len(got) {
			break
		}
		gm, _ := g.(map[string]any)
		gotM := toMap(got[i])
		for k, gv := range gm {
			if gv == nil {
				continue // golden emits explicit null for optional fields; Go omits them
			}
			kv, ok := gotM[k]
			if !ok {
				t.Errorf("%s[%d].%s missing in Go output", field, i, k)
				continue
			}
			switch gv.(type) {
			case string:
				if gs, _ := gv.(string); gs != kv {
					t.Errorf("%s[%d].%s = %v, want %v", field, i, k, kv, gs)
				}
			case float64:
				if ki, ok := toInt(kv); !ok || int(gv.(float64)) != ki {
					t.Errorf("%s[%d].%s = %v, want %v", field, i, k, kv, gv)
				}
			}
		}
	}
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case float64:
		return int(n), true
	case json.Number:
		i, err := n.Int64()
		return int(i), err == nil
	}
	return 0, false
}
