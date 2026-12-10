// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Package stats aggregates PlayRecords into WrappedReport / StatsSummary
// JSON payloads — the pure-Go heart of navidrome-wrapped. No wasm, no host
// calls: everything here is testable on host Go.
//
// JSON shapes follow the shared contract. The cross-agent schema lives in
// plugin/schema.json.
//
// Aggregations provided (all filterable by Period — see period.go):
//   - top artists / albums / tracks / genres (top-N ordering, tie-break by name)
//   - total minutes listened (totalListeningMs)
//   - listening streaks (calendar-day based, longest + current)
//   - busiest day (day-of-week histogram + busiestDay)
//   - busiest hour (hour-of-day histogram)
//   - new artists discovered (firstPlayAt per artist within/after period)
//   - play counts (totalPlays)
//   - timeline / bucketed history (minutesByMonth, day/week buckets)
package stats

import (
	"navidrome-wrapped/plugin/internal/scrobble"
)

// ArtistRef is a credited artist reference (MBID may be empty). Aliased to
// scrobble.ArtistRef so the capture and stats layers share one type.
type ArtistRef = scrobble.ArtistRef

// PlayRecord is one counted play, stored under KVStore key play:<user>:<ts/60>:<trackId>.
// Shape is the cross-agent contract; identical to
// scrobble.PlayRecord — agents interop via JSON. Aliased so the capture and
// stats layers share one type.
type PlayRecord = scrobble.PlayRecord

// TrackEntry is one top-track row: {trackId,title,album,artist,plays,artworkUrl}.
type TrackEntry struct {
	TrackID    string `json:"trackId"`
	Title      string `json:"title"`
	Album      string `json:"album"`
	Artist     string `json:"artist"`
	Plays      int    `json:"plays"`
	ArtworkURL string `json:"artworkUrl,omitempty"`
}

// ArtistEntry is one top-artist row: {name,mbid,plays,artworkUrl}.
type ArtistEntry struct {
	Name       string `json:"name"`
	MBID       string `json:"mbid,omitempty"`
	Plays      int    `json:"plays"`
	ArtworkURL string `json:"artworkUrl,omitempty"`
}

// AlbumEntry is one top-album row: {name,artist,plays,artworkUrl}.
type AlbumEntry struct {
	Name       string `json:"name"`
	Artist     string `json:"artist"`
	Plays      int    `json:"plays"`
	ArtworkURL string `json:"artworkUrl,omitempty"`
}

// GenreEntry is one top-genre row: {name,plays}.
type GenreEntry struct {
	Name  string `json:"name"`
	Plays int    `json:"plays"`
}

// FirstPlay identifies the first play of a period: {trackId,title,artist,playedAt}.
type FirstPlay struct {
	TrackID  string `json:"trackId"`
	Title    string `json:"title"`
	Artist   string `json:"artist"`
	PlayedAt int64  `json:"playedAt"`
}

// NewArtist is one newly-discovered artist: {name,firstPlayAt}.
type NewArtist struct {
	Name        string `json:"name"`
	FirstPlayAt int64  `json:"firstPlayAt"`
}

// WrappedReport is the full year-in-review payload.
// Stored under KVStore key wrapped:<user>:<period> and POSTed to the
// companion service at /api/snapshot with kind:"wrapped".
type WrappedReport struct {
	User         string `json:"user"`
	Period       string `json:"period"`
	GeneratedAt  int64  `json:"generatedAt"`
	TotalPlays   int    `json:"totalPlays"`
	TotalMinutes int    `json:"totalMinutes"`
	TotalMs      int64  `json:"totalListeningMs"`
	// ListeningMs aliases TotalMs for the JS contract field name.
	ListeningMs int64         `json:"listeningMs,omitempty"`
	TopTracks   []TrackEntry  `json:"topTracks"`
	TopArtists  []ArtistEntry `json:"topArtists"`
	TopAlbums   []AlbumEntry  `json:"topAlbums"`
	TopGenres   []GenreEntry  `json:"topGenres"`
	// HourHistogram has 24 slots (index = hour of day, local time).
	HourHistogram []int `json:"hourHistogram"`
	// WeekdayHistogram has 7 slots (index 0 = Sunday).
	WeekdayHistogram []int `json:"weekdayHistogram"`
	// BusiestDay: 0=Sunday … 6=Saturday. -1 when no plays.
	BusiestDay int `json:"busiestDay"`
	// BusiestHour: 0–23. -1 when no plays.
	BusiestHour       int         `json:"busiestHour"`
	FirstPlayOfPeriod *FirstPlay  `json:"firstPlayOfPeriod,omitempty"`
	NewArtists        []NewArtist `json:"newArtists"`
	LongestStreakDays int         `json:"longestStreakDays"`
	CurrentStreakDays int         `json:"currentStreakDays"`
	// MinutesByMonth has 12 slots (index = calendar month 0–11).
	MinutesByMonth []int `json:"minutesByMonth"`
}

// StatsSummary is the live-stats payload (KV key stats:<user>:<period>).
// It is the WrappedReport minus story-specific fields — same aggregation core.
type StatsSummary struct {
	User              string        `json:"user"`
	Period            string        `json:"period"`
	GeneratedAt       int64         `json:"generatedAt"`
	TotalPlays        int           `json:"totalPlays"`
	TotalMinutes      int           `json:"totalMinutes"`
	TotalMs           int64         `json:"totalListeningMs"`
	ListeningMs       int64         `json:"listeningMs,omitempty"`
	TopTracks         []TrackEntry  `json:"topTracks"`
	TopArtists        []ArtistEntry `json:"topArtists"`
	TopAlbums         []AlbumEntry  `json:"topAlbums"`
	TopGenres         []GenreEntry  `json:"topGenres"`
	HourHistogram     []int         `json:"hourHistogram"`
	WeekdayHistogram  []int         `json:"weekdayHistogram"`
	BusiestDay        int           `json:"busiestDay"`
	BusiestHour       int           `json:"busiestHour"`
	LongestStreakDays int           `json:"longestStreakDays"`
	CurrentStreakDays int           `json:"currentStreakDays"`
	MinutesByMonth    []int         `json:"minutesByMonth"`
}
