// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package scrobble

import (
	"encoding/json"
	"strings"
)

// ArtistRef is a credited artist reference (MBID may be empty).
type ArtistRef struct {
	ID   string `json:"id,omitempty"`
	Name string `json:"name"`
	MBID string `json:"mbid,omitempty"`
}

// PlayRecord is one counted play, stored under KVStore key play:<user>:<ts/60>:<trackId>.
// Shape is the cross-agent contract — the plugin and the service validate
// against plugin/schema.json which mirrors this struct.
type PlayRecord struct {
	TrackID string `json:"trackId"`
	Title   string `json:"title"`
	Album   string `json:"album"`
	Artist  string `json:"artist"`
	// Genre is the track's primary genre (from the library). Optional: older
	// records and backfilled records may lack it.
	Genre       string      `json:"genre,omitempty"`
	Artists     []ArtistRef `json:"artists,omitempty"`
	DurationSec float32     `json:"durationSec"`
	PlayedMs    *int64      `json:"playedMs"`
	Counted     bool        `json:"counted"`
	PlayedAt    int64       `json:"playedAt"`
	PlayerName  string      `json:"playerName"`
	// Source: "scrobble" (dispatched scrobble, counted=true), "report" (playback
	// report with counted verdict), or "backfill" (seeded from scrobbleRetriever;
	// playedMs is null, counted=true).
	Source string `json:"source"`
	// AlbumID, AlbumTrackCount, AlbumYear and ArtworkThumb are resolved via
	// subsonicapi at capture time. All optional (omitempty): old/backfilled
	// records lack them and consumers must fall back gracefully.
	AlbumID         string `json:"albumId,omitempty"`
	AlbumTrackCount int    `json:"albumTrackCount,omitempty"`
	AlbumYear       int    `json:"albumYear,omitempty"`
	// ArtworkThumb is a base64 (std) JPEG/PNG album-cover thumbnail, ≤64×64.
	ArtworkThumb string `json:"artworkThumb,omitempty"`
}

// StatsSummary is the live-stats payload shape (hour-of-day, day-of-week, streaks…).
// Full contract in schema.json.
type StatsSummary struct {
	User              string `json:"user"`
	Period            string `json:"period"`
	GeneratedAt       int64  `json:"generatedAt"`
	TotalPlays        int    `json:"totalPlays"`
	TotalListeningMs  int64  `json:"totalListeningMs"`
	HourHistogram     []int  `json:"hourHistogram"`
	WeekdayHistogram  []int  `json:"weekdayHistogram"`
	LongestStreakDays int    `json:"longestStreakDays"`
}

// PlayBucketSec is the key time-bucket width. Scrobble and playback-report
// events for the same play can carry slightly different timestamps; bucketing
// to the minute makes both land on one key so the play is stored once.
const PlayBucketSec = 60

// escSeg makes a user name / track id safe to embed in a ":"-delimited key.
// "%" is escaped first so the encoding is injective ("a%3A" and "a:" differ).
func escSeg(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "%", "%25"), ":", "%3A")
}

// UnescSeg reverses escSeg.
func UnescSeg(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "%3A", ":"), "%25", "%")
}

// PlayKey builds the KVStore key for a play record:
// play:<user>:<ts/60>:<trackId>. The timestamp segment is a MINUTE bucket
// (floor(playedAt/60)), not seconds; the exact time lives in the record's
// PlayedAt. Multiply the segment by PlayBucketSec to get unix seconds.
// user and trackId are percent-escaped (":" -> "%3A", "%" -> "%25") so a
// username containing ":" can't make one user's prefix match another's keys.
func PlayKey(user string, playedAt int64, trackID string) string {
	return PlayPrefix(user) + itoa(playedAt/PlayBucketSec) + ":" + escSeg(trackID)
}

// PlayPrefix returns the prefix used to scan a user's play records.
func PlayPrefix(user string) string { return "play:" + escSeg(user) + ":" }

// PlayKeyTimeSeg extracts the raw timestamp segment of a key built with
// PlayPrefix(user) (ok=false if malformed or non-numeric).
func PlayKeyTimeSeg(key, prefix string) (int64, bool) {
	if !strings.HasPrefix(key, prefix) {
		return 0, false
	}
	rest := key[len(prefix):]
	i := strings.IndexByte(rest, ':')
	if i <= 0 {
		return 0, false
	}
	var n int64
	for _, c := range rest[:i] {
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int64(c-'0')
		if n > 1e15 {
			return 0, false
		}
	}
	return n, true
}

// LegacySecondsThreshold: key segments above this are legacy second-granularity
// timestamps (unix seconds are ~1.7e9 today, >1e9 since 2001); minute buckets
// are ~2.9e7 today and only reach 1e9 around year 3900.
const LegacySecondsThreshold = 1_000_000_000

// KeyTimeSeconds converts a key time segment to unix seconds, treating values
// above LegacySecondsThreshold as already being seconds (pre-migration keys).
func KeyTimeSeconds(seg int64) int64 {
	if seg > LegacySecondsThreshold {
		return seg
	}
	return seg * PlayBucketSec
}

// SessionKey builds the KVStore/Cache key for now-playing/session state.
func SessionKey(user, playerID string) string { return "session:" + user + ":" + playerID }

// WrappedKey builds the KVStore key for a precomputed Wrapped report.
func WrappedKey(user, period string) string { return "wrapped:" + user + ":" + period }

// StatsKey builds the KVStore key for a precomputed stats summary.
func StatsKey(user, period string) string { return "stats:" + user + ":" + period }

// MarshalPlay serializes a PlayRecord to JSON for KVStore storage or HTTP push.
func MarshalPlay(r PlayRecord) (string, error) {
	b, err := json.Marshal(r)
	return string(b), err
}

// UnmarshalPlay parses a stored/pushed play record JSON.
func UnmarshalPlay(s string) (PlayRecord, error) {
	var r PlayRecord
	err := json.Unmarshal([]byte(s), &r)
	return r, err
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
