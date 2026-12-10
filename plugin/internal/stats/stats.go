// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Aggregation core: the pure functions that turn []PlayRecord into
// WrappedReport / StatsSummary. Everything here is host-testable.
package stats

import (
	"encoding/json"
	"sort"
	"time"
)

// Aggregate builds a full WrappedReport from play records for a user/period.
//
// Contract (testdata/expected-wrapped-2026.json + scripts/seed-test-data.js):
//   - Only counted=true plays are aggregated (a scrobble row = a counted play;
//     counted=false reports are partial plays that don't count).
//   - minutesByMonth uses round(playedMs/60000) per play (JS Math.round parity).
//   - hourHistogram/weekdayHistogram are UTC-based.
//   - topGenres aggregates the PlayRecord.Genre field when present.
//
// Steps:
//  1. Filter records by period AND counted=true.
//  2. Compute totals (plays, ms, minutes).
//  3. Build top-N lists (tracks, artists, albums, genres).
//  4. Hour-of-day and weekday histograms.
//  5. Longest + current streak (calendar days).
//  6. First play of period.
//  7. New artists (firstPlayAt within period).
//  8. Minutes-by-month timeline.
//
// topN controls how many entries each top list contains (default 10).
// now is the generation timestamp (unix seconds); pass 0 to use time.Now().
func Aggregate(user, period string, recs []PlayRecord, topN int, now int64) (*WrappedReport, error) {
	p, err := ParsePeriod(period)
	if err != nil {
		return nil, err
	}
	if topN <= 0 {
		topN = 10
	}
	if now == 0 {
		now = time.Now().Unix()
	}
	filtered := countedIn(p.Filter(recs))

	report := &WrappedReport{
		User:             user,
		Period:           p.String(),
		GeneratedAt:      now,
		TotalPlays:       len(filtered),
		TopTracks:        []TrackEntry{},
		TopArtists:       []ArtistEntry{},
		TopAlbums:        []AlbumEntry{},
		TopGenres:        []GenreEntry{},
		HourHistogram:    make([]int, 24),
		WeekdayHistogram: make([]int, 7),
		BusiestDay:       -1,
		BusiestHour:      -1,
		NewArtists:       []NewArtist{},
		MinutesByMonth:   make([]int, 12),
	}
	if len(filtered) == 0 {
		return report, nil
	}

	// Totals.
	var totalMs int64
	for _, r := range filtered {
		if r.PlayedMs != nil {
			totalMs += *r.PlayedMs
		} else if r.DurationSec > 0 {
			totalMs += int64(r.DurationSec * 1000)
		}
	}
	report.TotalMs = totalMs
	report.ListeningMs = totalMs
	report.TotalMinutes = roundMinutes(totalMs)

	// Top tracks (by play count, tie-break by title).
	report.TopTracks = topTracks(filtered, topN)
	// Top artists (by play count, tie-break by name).
	report.TopArtists = topArtists(filtered, topN)
	// Top albums (by play count, tie-break by name+artist).
	report.TopAlbums = topAlbums(filtered, topN)
	// Top genres (by play count, tie-break by name) — from PlayRecord.Genre.
	report.TopGenres = topGenres(filtered, topN)

	// Hour-of-day histogram (UTC).
	for _, r := range filtered {
		t := time.Unix(r.PlayedAt, 0).In(Loc)
		report.HourHistogram[t.Hour()]++
	}
	// Weekday histogram (0=Sunday, UTC).
	for _, r := range filtered {
		t := time.Unix(r.PlayedAt, 0).In(Loc)
		report.WeekdayHistogram[int(t.Weekday())]++
	}
	// Busiest hour.
	maxHour := 0
	for i, c := range report.HourHistogram {
		if c > report.HourHistogram[maxHour] {
			maxHour = i
		}
	}
	if report.HourHistogram[maxHour] > 0 {
		report.BusiestHour = maxHour
	}
	// Busiest day.
	maxDay := 0
	for i, c := range report.WeekdayHistogram {
		if c > report.WeekdayHistogram[maxDay] {
			maxDay = i
		}
	}
	if report.WeekdayHistogram[maxDay] > 0 {
		report.BusiestDay = maxDay
	}

	// Streaks (calendar days, UTC).
	report.LongestStreakDays, report.CurrentStreakDays = calcStreaks(filtered)

	// First play of period.
	first := filtered[0]
	for _, r := range filtered {
		if r.PlayedAt < first.PlayedAt {
			first = r
		}
	}
	report.FirstPlayOfPeriod = &FirstPlay{
		TrackID:  first.TrackID,
		Title:    first.Title,
		Artist:   first.Artist,
		PlayedAt: first.PlayedAt,
	}

	// New artists: artists whose FIRST-EVER play (over all records, including
	// uncounted ones — matching the JS golden's firstArtistPlay) falls inside
	// the period. Sorted by firstPlayAt ascending.
	report.NewArtists = newArtistsInPeriod(recs, p)

	// Minutes by month (timeline). Per-play round() matches the JS golden.
	for _, r := range filtered {
		t := time.Unix(r.PlayedAt, 0).In(Loc)
		ms := int64(0)
		if r.PlayedMs != nil {
			ms = *r.PlayedMs
		} else if r.DurationSec > 0 {
			ms = int64(r.DurationSec * 1000)
		}
		report.MinutesByMonth[int(t.Month())-1] += roundMillis(ms)
	}

	return report, nil
}

// BuildStats is the lighter-weight live-stats payload (no first-play, no new
// artists — those are Wrapped-story-only fields). Same counted-only contract.
func BuildStats(user, period string, recs []PlayRecord, topN int, now int64) (*StatsSummary, error) {
	p, err := ParsePeriod(period)
	if err != nil {
		return nil, err
	}
	if topN <= 0 {
		topN = 10
	}
	if now == 0 {
		now = time.Now().Unix()
	}
	filtered := countedIn(p.Filter(recs))

	summary := &StatsSummary{
		User:             user,
		Period:           p.String(),
		GeneratedAt:      now,
		TotalPlays:       len(filtered),
		TopTracks:        []TrackEntry{},
		TopArtists:       []ArtistEntry{},
		TopAlbums:        []AlbumEntry{},
		TopGenres:        []GenreEntry{},
		HourHistogram:    make([]int, 24),
		WeekdayHistogram: make([]int, 7),
		BusiestDay:       -1,
		BusiestHour:      -1,
		MinutesByMonth:   make([]int, 12),
	}
	if len(filtered) == 0 {
		return summary, nil
	}

	// Totals.
	var totalMs int64
	for _, r := range filtered {
		if r.PlayedMs != nil {
			totalMs += *r.PlayedMs
		} else if r.DurationSec > 0 {
			totalMs += int64(r.DurationSec * 1000)
		}
	}
	summary.TotalMs = totalMs
	summary.ListeningMs = totalMs
	summary.TotalMinutes = roundMinutes(totalMs)

	// Top lists.
	summary.TopTracks = topTracks(filtered, topN)
	summary.TopArtists = topArtists(filtered, topN)
	summary.TopAlbums = topAlbums(filtered, topN)
	summary.TopGenres = topGenres(filtered, topN)

	// Histograms.
	for _, r := range filtered {
		t := time.Unix(r.PlayedAt, 0).In(Loc)
		summary.HourHistogram[t.Hour()]++
	}
	for _, r := range filtered {
		t := time.Unix(r.PlayedAt, 0).In(Loc)
		summary.WeekdayHistogram[int(t.Weekday())]++
	}
	maxHour := 0
	for i, c := range summary.HourHistogram {
		if c > summary.HourHistogram[maxHour] {
			maxHour = i
		}
	}
	if summary.HourHistogram[maxHour] > 0 {
		summary.BusiestHour = maxHour
	}
	maxDay := 0
	for i, c := range summary.WeekdayHistogram {
		if c > summary.WeekdayHistogram[maxDay] {
			maxDay = i
		}
	}
	if summary.WeekdayHistogram[maxDay] > 0 {
		summary.BusiestDay = maxDay
	}

	// Streaks.
	summary.LongestStreakDays, summary.CurrentStreakDays = calcStreaks(filtered)

	// Minutes by month.
	for _, r := range filtered {
		t := time.Unix(r.PlayedAt, 0).In(Loc)
		ms := int64(0)
		if r.PlayedMs != nil {
			ms = *r.PlayedMs
		} else if r.DurationSec > 0 {
			ms = int64(r.DurationSec * 1000)
		}
		summary.MinutesByMonth[int(t.Month())-1] += roundMillis(ms)
	}

	return summary, nil
}

// countedIn keeps only counted=true records (the aggregation contract: a
// scrobble row exists for every counted play; counted=false reports are
// partial plays that don't count toward stats).
func countedIn(recs []PlayRecord) []PlayRecord {
	out := make([]PlayRecord, 0, len(recs))
	for _, r := range recs {
		if r.Counted {
			out = append(out, r)
		}
	}
	return out
}

// roundMinutes converts ms to whole minutes with round-half-up (JS Math.round parity).
func roundMinutes(ms int64) int {
	return int((ms + 30000) / 60000)
}

// roundMillis converts ms to whole minutes with round-half-up (per-play, for
// minutesByMonth accumulation — matches the JS golden's Math.round per play).
func roundMillis(ms int64) int {
	return int((ms + 30000) / 60000)
}

// ---------------------------------------------------------------------------
// Top-N aggregations.
// ---------------------------------------------------------------------------

type trackCount struct {
	TrackID string
	Title   string
	Album   string
	Artist  string
	Plays   int
}

func topTracks(recs []PlayRecord, n int) []TrackEntry {
	m := make(map[string]*trackCount)
	for _, r := range recs {
		tc, ok := m[r.TrackID]
		if !ok {
			tc = &trackCount{TrackID: r.TrackID, Title: r.Title, Album: r.Album, Artist: r.Artist}
			m[r.TrackID] = tc
		}
		tc.Plays++
	}
	sorted := make([]*trackCount, 0, len(m))
	for _, v := range m {
		sorted = append(sorted, v)
	}
	// Sort by plays desc, then title asc.
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Plays != sorted[j].Plays {
			return sorted[i].Plays > sorted[j].Plays
		}
		return sorted[i].Title < sorted[j].Title
	})
	if len(sorted) > n {
		sorted = sorted[:n]
	}
	out := make([]TrackEntry, len(sorted))
	for i, tc := range sorted {
		out[i] = TrackEntry{
			TrackID: tc.TrackID,
			Title:   tc.Title,
			Album:   tc.Album,
			Artist:  tc.Artist,
			Plays:   tc.Plays,
		}
	}
	return out
}

type artistCount struct {
	Name  string
	MBID  string
	Plays int
}

func topArtists(recs []PlayRecord, n int) []ArtistEntry {
	m := make(map[string]*artistCount)
	for _, r := range recs {
		name := r.Artist
		if name == "" {
			continue
		}
		ac, ok := m[name]
		if !ok {
			ac = &artistCount{Name: name}
			m[name] = ac
		}
		ac.Plays++
		// Prefer MBID from the artists[] field if present (first non-empty).
		if ac.MBID == "" && len(r.Artists) > 0 && r.Artists[0].MBID != "" {
			ac.MBID = r.Artists[0].MBID
		}
	}
	sorted := make([]*artistCount, 0, len(m))
	for _, v := range m {
		sorted = append(sorted, v)
	}
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Plays != sorted[j].Plays {
			return sorted[i].Plays > sorted[j].Plays
		}
		return sorted[i].Name < sorted[j].Name
	})
	if len(sorted) > n {
		sorted = sorted[:n]
	}
	out := make([]ArtistEntry, len(sorted))
	for i, ac := range sorted {
		out[i] = ArtistEntry{
			Name:  ac.Name,
			MBID:  ac.MBID,
			Plays: ac.Plays,
		}
	}
	return out
}

type albumCount struct {
	Name   string
	Artist string
	Plays  int
}

func topAlbums(recs []PlayRecord, n int) []AlbumEntry {
	type key struct{ Name, Artist string }
	m := make(map[key]*albumCount)
	for _, r := range recs {
		if r.Album == "" {
			continue
		}
		k := key{Name: r.Album, Artist: r.Artist}
		ac, ok := m[k]
		if !ok {
			ac = &albumCount{Name: r.Album, Artist: r.Artist}
			m[k] = ac
		}
		ac.Plays++
	}
	sorted := make([]*albumCount, 0, len(m))
	for _, v := range m {
		sorted = append(sorted, v)
	}
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Plays != sorted[j].Plays {
			return sorted[i].Plays > sorted[j].Plays
		}
		return sorted[i].Name < sorted[j].Name
	})
	if len(sorted) > n {
		sorted = sorted[:n]
	}
	out := make([]AlbumEntry, len(sorted))
	for i, ac := range sorted {
		out[i] = AlbumEntry{
			Name:   ac.Name,
			Artist: ac.Artist,
			Plays:  ac.Plays,
		}
	}
	return out
}

type genreCount struct {
	Name  string
	Plays int
}

// topGenres aggregates PlayRecord.Genre by play count (tie-break by name).
func topGenres(recs []PlayRecord, n int) []GenreEntry {
	m := make(map[string]*genreCount)
	for _, r := range recs {
		if r.Genre == "" {
			continue
		}
		gc, ok := m[r.Genre]
		if !ok {
			gc = &genreCount{Name: r.Genre}
			m[r.Genre] = gc
		}
		gc.Plays++
	}
	sorted := make([]*genreCount, 0, len(m))
	for _, v := range m {
		sorted = append(sorted, v)
	}
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Plays != sorted[j].Plays {
			return sorted[i].Plays > sorted[j].Plays
		}
		return sorted[i].Name < sorted[j].Name
	})
	if len(sorted) > n {
		sorted = sorted[:n]
	}
	out := make([]GenreEntry, len(sorted))
	for i, gc := range sorted {
		out[i] = GenreEntry{Name: gc.Name, Plays: gc.Plays}
	}
	return out
}

// ---------------------------------------------------------------------------
// Streaks (calendar-day based).
// ---------------------------------------------------------------------------

// calcStreaks returns (longestStreak, currentStreak) in calendar days.
// A streak is a run of consecutive days (UTC) on which the user listened.
// CurrentStreak counts backwards from the most recent play.
func calcStreaks(recs []PlayRecord) (int, int) {
	if len(recs) == 0 {
		return 0, 0
	}
	// Collect unique local calendar dates in Loc (YYYYMMDD as int).
	seen := make(map[int]bool)
	for _, r := range recs {
		t := time.Unix(r.PlayedAt, 0).In(Loc)
		day := t.Year()*10000 + int(t.Month())*100 + t.Day()
		seen[day] = true
	}
	// Sort dates ascending.
	days := make([]int, 0, len(seen))
	for d := range seen {
		days = append(days, d)
	}
	sort.Ints(days)

	// Longest streak: scan for the longest run of consecutive days.
	longest := 1
	current := 1
	prev := days[0]
	for i := 1; i < len(days); i++ {
		if isConsecutiveDay(prev, days[i]) {
			current++
			if current > longest {
				longest = current
			}
		} else {
			current = 1
		}
		prev = days[i]
	}

	// Current streak: count backwards from the most recent day.
	// The "current" streak may be broken if the last day is >1 day ago;
	// in that case currentStreak is still 1 (the last day), which matches
	// Spotify Wrapped's behavior (it only counts if you're still on a streak
	// today, but for simplicity we report the last run's length).
	currentStreak := 1
	for i := len(days) - 2; i >= 0; i-- {
		if isConsecutiveDay(days[i], days[i+1]) {
			currentStreak++
		} else {
			break
		}
	}

	return longest, currentStreak
}

// isConsecutiveDay returns true if dayB is the next calendar day after dayA.
func isConsecutiveDay(dayA, dayB int) bool {
	// dayA/dayB are YYYYMMDD.
	aY, aM, aD := dayA/10000, (dayA/100)%100, dayA%100
	bY, bM, bD := dayB/10000, (dayB/100)%100, dayB%100
	tA := time.Date(aY, time.Month(aM), aD, 0, 0, 0, 0, time.UTC)
	tB := time.Date(bY, time.Month(bM), bD, 0, 0, 0, 0, time.UTC)
	return tB.Sub(tA) == 24*time.Hour
}

// ---------------------------------------------------------------------------
// New artists.
// ---------------------------------------------------------------------------

// newArtistsInPeriod returns artists whose first-ever play (computed over ALL
// records — counted or not, matching the JS golden's firstArtistPlay) falls
// inside the period [p.Start, p.End). For all-time periods every artist
// qualifies. Sorted by firstPlayAt ascending.
func newArtistsInPeriod(recs []PlayRecord, p Period) []NewArtist {
	firstPlay := make(map[string]int64)
	for _, r := range recs {
		if r.Artist == "" {
			continue
		}
		ts, ok := firstPlay[r.Artist]
		if !ok || r.PlayedAt < ts {
			firstPlay[r.Artist] = r.PlayedAt
		}
	}
	out := make([]NewArtist, 0, len(firstPlay))
	for name, ts := range firstPlay {
		if p.Kind == "all-time" || (ts >= p.Start && ts < p.End) {
			out = append(out, NewArtist{Name: name, FirstPlayAt: ts})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].FirstPlayAt < out[j].FirstPlayAt
	})
	return out
}

// marshalJSON is a test helper wrapper around json.Marshal.
func marshalJSON(v any) ([]byte, error) {
	return json.Marshal(v)
}
