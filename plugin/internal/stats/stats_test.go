// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package stats

import (
	"encoding/json"
	"testing"
	"time"
)

// mkRec builds a PlayRecord for tests.
func mkRec(trackID, title, album, artist string, playedAt int64, playedMs *int64) PlayRecord {
	return PlayRecord{
		TrackID:     trackID,
		Title:       title,
		Album:       album,
		Artist:      artist,
		DurationSec: 240,
		PlayedMs:    playedMs,
		Counted:     true,
		PlayedAt:    playedAt,
		Source:      "scrobble",
	}
}

func ptr(v int64) *int64 { return &v }

// ts is a test helper: unix seconds for a UTC date+hour.
func ts(y int, month time.Month, day int, hour int) int64 {
	return time.Date(y, month, day, hour, 0, 0, 0, time.UTC).Unix()
}

// ---------------------------------------------------------------------------
// Period parsing & filtering
// ---------------------------------------------------------------------------

func TestParsePeriod_AllTime(t *testing.T) {
	for _, s := range []string{"all-time", "all", ""} {
		p, err := ParsePeriod(s)
		if err != nil {
			t.Fatalf("ParsePeriod(%q): %v", s, err)
		}
		if p.Kind != "all-time" {
			t.Fatalf("ParsePeriod(%q).Kind = %q, want all-time", s, p.Kind)
		}
		if p.String() != "all-time" {
			t.Fatalf("String() = %q, want all-time", p.String())
		}
	}
}

func TestParsePeriod_Year(t *testing.T) {
	p, err := ParsePeriod("2026")
	if err != nil {
		t.Fatal(err)
	}
	if p.Kind != "year" || p.Year != 2026 {
		t.Fatalf("got %+v", p)
	}
	wantStart := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
	wantEnd := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
	if p.Start != wantStart || p.End != wantEnd {
		t.Fatalf("range = [%d,%d), want [%d,%d)", p.Start, p.End, wantStart, wantEnd)
	}
	if p.String() != "2026" {
		t.Fatalf("String() = %q", p.String())
	}
	if !p.Contains(wantStart) || !p.Contains(wantEnd-1) || p.Contains(wantEnd) {
		t.Fatal("Contains boundary wrong")
	}
}

func TestParsePeriod_Month(t *testing.T) {
	p, err := ParsePeriod("2026-12")
	if err != nil {
		t.Fatal(err)
	}
	if p.Kind != "month" || p.Year != 2026 || p.Month != 12 {
		t.Fatalf("got %+v", p)
	}
	wantStart := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC).Unix()
	wantEnd := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
	if p.Start != wantStart || p.End != wantEnd {
		t.Fatalf("range = [%d,%d)", p.Start, p.End)
	}
	if p.String() != "2026-12" {
		t.Fatalf("String() = %q", p.String())
	}
}

func TestParsePeriod_Week(t *testing.T) {
	// 2026-01-01 is a Thursday. ISO week 1 of 2026 starts Mon 2025-12-29.
	// Week 2 starts Mon 2026-01-05.
	p, err := ParsePeriod("2026-W01")
	if err != nil {
		t.Fatal(err)
	}
	if p.Kind != "week" || p.Year != 2026 || p.Week != 1 {
		t.Fatalf("got %+v", p)
	}
	wantStart := time.Date(2025, 12, 29, 0, 0, 0, 0, time.UTC).Unix()
	if p.Start != wantStart {
		t.Fatalf("week start = %d (%s), want %d", p.Start,
			time.Unix(p.Start, 0).UTC().Format(time.RFC3339), wantStart)
	}
	if p.End != wantStart+7*86400 {
		t.Fatalf("week end = %d, want start+7d", p.End)
	}

	p2, err := ParsePeriod("2026-W02")
	if err != nil {
		t.Fatal(err)
	}
	wantStart2 := time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC).Unix()
	if p2.Start != wantStart2 {
		t.Fatalf("W02 start = %d (%s), want %d", p2.Start,
			time.Unix(p2.Start, 0).UTC().Format(time.RFC3339), wantStart2)
	}
}

func TestParsePeriod_Invalid(t *testing.T) {
	for _, s := range []string{"banana", "2026-13", "2026-W54", "2026-W0", "20x6"} {
		if _, err := ParsePeriod(s); err == nil {
			t.Fatalf("ParsePeriod(%q): expected error", s)
		}
	}
}

func TestPeriod_Filter(t *testing.T) {
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 5, 10), nil),   // in 2026-W02
		mkRec("t2", "B", "X", "Art", ts(2025, 12, 30, 10), nil), // in 2026-W01
		mkRec("t3", "C", "X", "Art", ts(2027, 3, 1, 10), nil),   // outside
	}
	p, _ := ParsePeriod("2026-W02")
	got := p.Filter(recs)
	if len(got) != 1 || got[0].TrackID != "t1" {
		t.Fatalf("W02 filter = %+v", got)
	}
	pAll, _ := ParsePeriod("all-time")
	if len(pAll.Filter(recs)) != 3 {
		t.Fatal("all-time filter lost records")
	}
	pYear, _ := ParsePeriod("2026")
	if len(pYear.Filter(recs)) != 1 {
		t.Fatalf("2026 filter = %d records, want 1", len(pYear.Filter(recs)))
	}
}

// ---------------------------------------------------------------------------
// Hour-of-day + weekday histogram
// ---------------------------------------------------------------------------

func TestAggregate_Histograms(t *testing.T) {
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 6, 15, 9), nil),  // Mon 09:00
		mkRec("t2", "B", "X", "Art", ts(2026, 6, 15, 9), nil),  // Mon 09:00 again
		mkRec("t3", "C", "X", "Art", ts(2026, 6, 16, 22), nil), // Tue 22:00
	}
	rep, err := Aggregate("u", "2026", recs, 10, 1767225600)
	if err != nil {
		t.Fatal(err)
	}
	if len(rep.HourHistogram) != 24 {
		t.Fatalf("hourHistogram len = %d", len(rep.HourHistogram))
	}
	if rep.HourHistogram[9] != 2 {
		t.Fatalf("hour 9 count = %d, want 2", rep.HourHistogram[9])
	}
	if rep.HourHistogram[22] != 1 {
		t.Fatalf("hour 22 count = %d, want 1", rep.HourHistogram[22])
	}
	if rep.BusiestHour != 9 {
		t.Fatalf("busiestHour = %d, want 9", rep.BusiestHour)
	}
	// 2026-06-15 is a Monday (weekday 1), 2026-06-16 is Tuesday (weekday 2).
	if rep.WeekdayHistogram[1] != 2 {
		t.Fatalf("weekday Mon count = %d, want 2", rep.WeekdayHistogram[1])
	}
	if rep.WeekdayHistogram[2] != 1 {
		t.Fatalf("weekday Tue count = %d, want 1", rep.WeekdayHistogram[2])
	}
	if rep.BusiestDay != 1 {
		t.Fatalf("busiestDay = %d, want 1 (Monday)", rep.BusiestDay)
	}
}

func TestAggregate_EmptyRecords(t *testing.T) {
	rep, err := Aggregate("u", "all-time", nil, 10, 1767225600)
	if err != nil {
		t.Fatal(err)
	}
	if rep.TotalPlays != 0 {
		t.Fatalf("totalPlays = %d", rep.TotalPlays)
	}
	if rep.BusiestHour != -1 || rep.BusiestDay != -1 {
		t.Fatalf("busiest = (%d,%d), want (-1,-1)", rep.BusiestHour, rep.BusiestDay)
	}
	if len(rep.HourHistogram) != 24 || len(rep.WeekdayHistogram) != 7 {
		t.Fatal("histograms not sized")
	}
}

// ---------------------------------------------------------------------------
// Top-N ordering
// ---------------------------------------------------------------------------

func TestAggregate_TopTracksOrdering(t *testing.T) {
	recs := []PlayRecord{
		mkRec("t1", "Frequent", "Alb", "Art", ts(2026, 1, 1, 0), nil),
		mkRec("t1", "Frequent", "Alb", "Art", ts(2026, 1, 2, 0), nil),
		mkRec("t1", "Frequent", "Alb", "Art", ts(2026, 1, 3, 0), nil),
		mkRec("t2", "Mid", "Alb", "Art", ts(2026, 1, 1, 0), nil),
		mkRec("t2", "Mid", "Alb", "Art", ts(2026, 1, 2, 0), nil),
		mkRec("t3", "Once", "Alb", "Art", ts(2026, 1, 1, 0), nil),
	}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	if len(rep.TopTracks) != 3 {
		t.Fatalf("topTracks len = %d", len(rep.TopTracks))
	}
	if rep.TopTracks[0].TrackID != "t1" || rep.TopTracks[0].Plays != 3 {
		t.Fatalf("top #1 = %+v, want t1/3", rep.TopTracks[0])
	}
	if rep.TopTracks[1].TrackID != "t2" || rep.TopTracks[1].Plays != 2 {
		t.Fatalf("top #2 = %+v, want t2/2", rep.TopTracks[1])
	}
	if rep.TopTracks[2].TrackID != "t3" {
		t.Fatalf("top #3 = %+v, want t3", rep.TopTracks[2])
	}
}

func TestAggregate_TopTracksTieBreak(t *testing.T) {
	// Equal play counts → tie-break by title ascending.
	recs := []PlayRecord{
		mkRec("tA", "Zebra", "Alb", "Art", ts(2026, 1, 1, 0), nil),
		mkRec("tB", "Apple", "Alb", "Art", ts(2026, 1, 1, 0), nil),
	}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	if rep.TopTracks[0].Title != "Apple" {
		t.Fatalf("tie-break failed: first = %+v, want Apple", rep.TopTracks[0])
	}
}

func TestAggregate_TopNLimit(t *testing.T) {
	var recs []PlayRecord
	for i := 0; i < 25; i++ {
		recs = append(recs, mkRec(string(rune('a'+i/26))+string(rune('a'+i%26)), "T", "A", "Art", ts(2026, 1, 1+i%28, 0), nil))
	}
	rep, _ := Aggregate("u", "all-time", recs, 5, 0)
	if len(rep.TopTracks) != 5 {
		t.Fatalf("topN=5 but got %d tracks", len(rep.TopTracks))
	}
	if len(rep.TopArtists) != 1 {
		t.Fatalf("all same artist → 1 entry, got %d", len(rep.TopArtists))
	}
}

func TestAggregate_TopArtistsMBIDCapture(t *testing.T) {
	recs := []PlayRecord{
		{
			TrackID: "t1", Title: "A", Album: "X", Artist: "Radiohead",
			Artists:  []ArtistRef{{Name: "Radiohead", MBID: "ab1234"}},
			PlayedAt: ts(2026, 1, 1, 0), Counted: true, DurationSec: 240,
		},
	}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	if len(rep.TopArtists) != 1 {
		t.Fatalf("topArtists = %+v", rep.TopArtists)
	}
	if rep.TopArtists[0].MBID != "ab1234" {
		t.Fatalf("mbid = %q, want ab1234", rep.TopArtists[0].MBID)
	}
}

// ---------------------------------------------------------------------------
// Streak math
// ---------------------------------------------------------------------------

func TestStreaks_SimpleRun(t *testing.T) {
	// Mon Jan 5, Tue Jan 6, Wed Jan 7 2026 → streak of 3.
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 5, 10), nil),
		mkRec("t2", "B", "X", "Art", ts(2026, 1, 6, 10), nil),
		mkRec("t3", "C", "X", "Art", ts(2026, 1, 7, 10), nil),
	}
	longest, current := calcStreaks(recs)
	if longest != 3 {
		t.Fatalf("longest = %d, want 3", longest)
	}
	if current != 3 {
		t.Fatalf("current = %d, want 3", current)
	}
}

func TestStreaks_MultiplePlaysSameDay(t *testing.T) {
	// 5 plays across 2 days → longest 2, current 2.
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 5, 8), nil),
		mkRec("t2", "B", "X", "Art", ts(2026, 1, 5, 20), nil),
		mkRec("t3", "C", "X", "Art", ts(2026, 1, 6, 9), nil),
		mkRec("t4", "D", "X", "Art", ts(2026, 1, 6, 21), nil),
	}
	longest, current := calcStreaks(recs)
	if longest != 2 || current != 2 {
		t.Fatalf("streaks = (%d,%d), want (2,2)", longest, current)
	}
}

func TestStreaks_GapBreaksStreak(t *testing.T) {
	// Jan 5, Jan 6, [gap], Jan 9, Jan 10 → longest 2.
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 5, 10), nil),
		mkRec("t2", "B", "X", "Art", ts(2026, 1, 6, 10), nil),
		mkRec("t3", "C", "X", "Art", ts(2026, 1, 9, 10), nil),
		mkRec("t4", "D", "X", "Art", ts(2026, 1, 10, 10), nil),
	}
	longest, _ := calcStreaks(recs)
	if longest != 2 {
		t.Fatalf("longest = %d, want 2", longest)
	}
}

func TestStreaks_MonthBoundary(t *testing.T) {
	// Jan 31 → Feb 1 is consecutive across a month boundary.
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 31, 10), nil),
		mkRec("t2", "B", "X", "Art", ts(2026, 2, 1, 10), nil),
	}
	longest, current := calcStreaks(recs)
	if longest != 2 || current != 2 {
		t.Fatalf("streaks = (%d,%d), want (2,2)", longest, current)
	}
}

func TestStreaks_LeapYear(t *testing.T) {
	// Feb 28 → Feb 29 2028 (leap year) are consecutive.
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2028, 2, 28, 10), nil),
		mkRec("t2", "B", "X", "Art", ts(2028, 2, 29, 10), nil),
	}
	longest, _ := calcStreaks(recs)
	if longest != 2 {
		t.Fatalf("leap-year streak = %d, want 2", longest)
	}
}

func TestStreaks_SinglePlay(t *testing.T) {
	recs := []PlayRecord{mkRec("t1", "A", "X", "Art", ts(2026, 1, 5, 10), nil)}
	longest, current := calcStreaks(recs)
	if longest != 1 || current != 1 {
		t.Fatalf("streaks = (%d,%d), want (1,1)", longest, current)
	}
}

func TestStreaks_Empty(t *testing.T) {
	longest, current := calcStreaks(nil)
	if longest != 0 || current != 0 {
		t.Fatalf("streaks = (%d,%d), want (0,0)", longest, current)
	}
}

func TestAggregate_StreaksInReport(t *testing.T) {
	// 23-day run.
	var recs []PlayRecord
	for i := 0; i < 23; i++ {
		recs = append(recs, mkRec("t", "A", "X", "Art", ts(2026, 3, 1+i, 12), nil))
	}
	rep, _ := Aggregate("u", "2026", recs, 10, 0)
	if rep.LongestStreakDays != 23 {
		t.Fatalf("longestStreakDays = %d, want 23", rep.LongestStreakDays)
	}
	if rep.CurrentStreakDays != 23 {
		t.Fatalf("currentStreakDays = %d, want 23", rep.CurrentStreakDays)
	}
}

// ---------------------------------------------------------------------------
// Totals & minutes
// ---------------------------------------------------------------------------

func TestAggregate_TotalMinutes(t *testing.T) {
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 1, 10), ptr(300000)), // 5 min
		mkRec("t2", "B", "X", "Art", ts(2026, 1, 2, 10), ptr(150000)), // 2.5 min → 2
		mkRec("t3", "C", "X", "Art", ts(2026, 1, 3, 10), ptr(450000)), // 7.5 min → 7
	}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	// 300000+150000+450000 = 900000 ms = 15 min.
	if rep.TotalMinutes != 15 {
		t.Fatalf("totalMinutes = %d, want 15", rep.TotalMinutes)
	}
	if rep.TotalMs != 900000 {
		t.Fatalf("totalMs = %d, want 900000", rep.TotalMs)
	}
}

func TestAggregate_MinutesByMonth(t *testing.T) {
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 15, 10), ptr(120000)), // Jan: 2 min
		mkRec("t2", "B", "X", "Art", ts(2026, 2, 15, 10), ptr(180000)), // Feb: 3 min
		mkRec("t3", "C", "X", "Art", ts(2026, 1, 20, 10), ptr(60000)),  // Jan: +1 min
	}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	if rep.MinutesByMonth[0] != 3 {
		t.Fatalf("Jan minutes = %d, want 3", rep.MinutesByMonth[0])
	}
	if rep.MinutesByMonth[1] != 3 {
		t.Fatalf("Feb minutes = %d, want 3", rep.MinutesByMonth[1])
	}
	if rep.MinutesByMonth[2] != 0 {
		t.Fatalf("Mar minutes = %d, want 0", rep.MinutesByMonth[2])
	}
	if len(rep.MinutesByMonth) != 12 {
		t.Fatalf("minutesByMonth len = %d", len(rep.MinutesByMonth))
	}
}

func TestAggregate_NilPlayedMsFallsBackToDuration(t *testing.T) {
	// playedMs nil (backfill records) → fall back to durationSec.
	recs := []PlayRecord{
		{TrackID: "t1", Title: "A", Album: "X", Artist: "Art", DurationSec: 180, Counted: true, PlayedAt: ts(2026, 1, 1, 10)},
	}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	if rep.TotalMs != 180000 {
		t.Fatalf("totalMs = %d, want 180000 (duration fallback)", rep.TotalMs)
	}
}

// ---------------------------------------------------------------------------
// First play of period
// ---------------------------------------------------------------------------

func TestAggregate_FirstPlayOfPeriod(t *testing.T) {
	recs := []PlayRecord{
		mkRec("t-late", "Late", "X", "Art", ts(2026, 6, 15, 10), nil),
		mkRec("t-first", "First", "X", "Art", ts(2026, 3, 2, 8), nil),
		mkRec("t-mid", "Mid", "X", "Art", ts(2026, 4, 1, 10), nil),
	}
	rep, _ := Aggregate("u", "2026", recs, 10, 0)
	if rep.FirstPlayOfPeriod == nil {
		t.Fatal("firstPlayOfPeriod nil")
	}
	if rep.FirstPlayOfPeriod.TrackID != "t-first" {
		t.Fatalf("firstPlay = %+v, want t-first", rep.FirstPlayOfPeriod)
	}
}

// ---------------------------------------------------------------------------
// New artists
// ---------------------------------------------------------------------------

func TestAggregate_NewArtists(t *testing.T) {
	// "New artists discovered" = artists whose FIRST-EVER play (over all
	// records, counted or not) falls inside the period — matching the JS
	// golden's firstArtistPlay semantics. Artist "Old" played before the
	// period, so is NOT new; "New" first appears inside it.
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Old", ts(2025, 12, 20, 10), nil), // first-ever play before period
		mkRec("t2", "B", "X", "New", ts(2026, 3, 1, 10), nil),   // first-ever play in period
		mkRec("t3", "C", "X", "Old", ts(2026, 3, 2, 10), nil),
		mkRec("t4", "D", "X", "New", ts(2026, 4, 1, 10), nil),
	}
	rep, _ := Aggregate("u", "2026", recs, 10, 0)
	names := map[string]bool{}
	for _, a := range rep.NewArtists {
		names[a.Name] = true
	}
	if !names["New"] {
		t.Fatalf("newArtists missing New: %+v", rep.NewArtists)
	}
	if names["Old"] {
		t.Fatalf("Old played before the period — should not be new: %+v", rep.NewArtists)
	}
	if rep.NewArtists[0].Name != "New" {
		t.Fatalf("newArtists order = %+v, want New first", rep.NewArtists)
	}
}

func TestAggregate_NewArtistsAllTime(t *testing.T) {
	// All-time period: every artist is "new" (their first play is in the set).
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Old", ts(2025, 12, 20, 10), nil),
		mkRec("t2", "B", "X", "New", ts(2026, 3, 1, 10), nil),
	}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	if len(rep.NewArtists) != 2 {
		t.Fatalf("all-time newArtists = %+v, want 2", rep.NewArtists)
	}
}

func TestAggregate_NewArtistsEmptyArtist(t *testing.T) {
	recs := []PlayRecord{mkRec("t1", "A", "X", "", ts(2026, 1, 1, 10), nil)}
	rep, _ := Aggregate("u", "all-time", recs, 10, 0)
	if len(rep.NewArtists) != 0 {
		t.Fatalf("empty-artist record produced %+v", rep.NewArtists)
	}
}

// ---------------------------------------------------------------------------
// BuildStats parity
// ---------------------------------------------------------------------------

func TestBuildStats_MatchesAggregateCore(t *testing.T) {
	recs := []PlayRecord{
		mkRec("t1", "A", "X", "Art", ts(2026, 1, 1, 10), ptr(60000)),
		mkRec("t2", "B", "X", "Art", ts(2026, 1, 2, 10), ptr(120000)),
	}
	s, err := BuildStats("u", "2026", recs, 10, 1767225600)
	if err != nil {
		t.Fatal(err)
	}
	if s.TotalPlays != 2 || s.TotalMs != 180000 || s.TotalMinutes != 3 {
		t.Fatalf("stats = %+v", s)
	}
	if s.User != "u" || s.Period != "2026" || s.GeneratedAt != 1767225600 {
		t.Fatalf("metadata = %+v", s)
	}
	if s.BusiestHour != 10 {
		t.Fatalf("busiestHour = %d, want 10", s.BusiestHour)
	}
}

func TestBuildStats_InvalidPeriod(t *testing.T) {
	if _, err := BuildStats("u", "nope", nil, 10, 0); err == nil {
		t.Fatal("expected error for bad period")
	}
}

// ---------------------------------------------------------------------------
// JSON shape
// ---------------------------------------------------------------------------

func TestWrappedReport_JSONShape(t *testing.T) {
	rep := &WrappedReport{
		User:              "alice",
		Period:            "2026",
		GeneratedAt:       1767225600,
		TotalPlays:        4821,
		TotalMinutes:      10205,
		TotalMs:           612300000,
		TopTracks:         []TrackEntry{{TrackID: "x", Title: "T", Album: "A", Artist: "Ar", Plays: 42}},
		TopArtists:        []ArtistEntry{{Name: "Ar", Plays: 42}},
		TopAlbums:         []AlbumEntry{{Name: "A", Artist: "Ar", Plays: 42}},
		TopGenres:         []GenreEntry{},
		HourHistogram:     make([]int, 24),
		WeekdayHistogram:  make([]int, 7),
		BusiestDay:        1,
		BusiestHour:       22,
		FirstPlayOfPeriod: &FirstPlay{TrackID: "x", Title: "T", Artist: "Ar", PlayedAt: 1767225600},
		NewArtists:        []NewArtist{},
		LongestStreakDays: 23,
		CurrentStreakDays: 5,
		MinutesByMonth:    make([]int, 12),
	}
	b, err := jsonMarshal(rep)
	if err != nil {
		t.Fatal(err)
	}
	// Spot-check required fields exist in the serialized form.
	for _, want := range []string{
		`"user":"alice"`, `"period":"2026"`, `"generatedAt":1767225600`,
		`"totalPlays":4821`, `"totalMinutes":10205`, `"totalListeningMs":612300000`,
		`"topTracks":[{"trackId":"x"`, `"topArtists":[{"name":"Ar"`,
		`"topAlbums":[{"name":"A"`, `"topGenres":[]`,
		`"hourHistogram":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]`,
		`"weekdayHistogram":[0,0,0,0,0,0,0]`,
		`"busiestDay":1`, `"busiestHour":22`,
		`"firstPlayOfPeriod":{"trackId":"x"`,
		`"newArtists":[]`,
		`"longestStreakDays":23`, `"currentStreakDays":5`,
		`"minutesByMonth":[0,0,0,0,0,0,0,0,0,0,0,0]`,
	} {
		if !contains(string(b), want) {
			t.Errorf("JSON missing %s\ngot: %s", want, b)
		}
	}
}

func jsonMarshal(v any) ([]byte, error) { return json.Marshal(v) }
func contains(s, sub string) bool       { return len(sub) == 0 || indexOf(s, sub) >= 0 }
func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

func TestYearsWithRecords(t *testing.T) {
	ts := func(y int) int64 { return time.Date(y, 6, 1, 12, 0, 0, 0, time.UTC).Unix() }
	recs := []PlayRecord{{PlayedAt: ts(2024)}, {PlayedAt: ts(2022)}, {PlayedAt: ts(2024)}, {PlayedAt: 0}, {PlayedAt: -5},
		{PlayedAt: time.Date(2023, 12, 31, 23, 59, 59, 0, time.UTC).Unix()}}
	got := YearsWithRecords(recs, "2026")
	want := []string{"2022", "2023", "2024", "2026"}
	if len(got) != len(want) {
		t.Fatalf("got %v want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v want %v", got, want)
		}
	}
	if g := YearsWithRecords(nil, ""); len(g) != 0 {
		t.Errorf("empty = %v", g)
	}
	if g := YearsWithRecords(recs[:1], "2024"); len(g) != 1 {
		t.Errorf("current year already present = %v", g)
	}
}
