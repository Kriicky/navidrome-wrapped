// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Package capture turns Navidrome scrobbler events (Scrobble/PlaybackReport/
// NowPlaying requests) into enriched PlayRecords: stores them in KVStore
// (persistent, indexed) and pushes them to the companion Wrapped service
// over HTTP (when pushEvents is enabled).
package capture

import (
	"encoding/json"
	"fmt"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"
	"github.com/navidrome/navidrome/plugins/pdk/go/pdk"
	"github.com/navidrome/navidrome/plugins/pdk/go/scrobbler"

	"navidrome-wrapped/plugin/internal/push"
	"navidrome-wrapped/plugin/internal/scrobble"
)

// Host-call seams (overridden in tests).
var (
	kvGet        = ndhost.KVStoreGet
	kvSet        = ndhost.KVStoreSet
	subsonicCall = ndhost.SubsonicAPICall
	subsonicRaw  = ndhost.SubsonicAPICallRaw
	cacheGet     = ndhost.CacheGetString
	cacheSet     = ndhost.CacheSetString
	pushEvent    = push.Event
	logWarn      = func(m string) { pdk.Log(pdk.LogWarn, m) }
)

// Captor writes play records and pushes events. main.go constructs one per
// plugin load; handlers call CaptureScrobble / CapturePlaybackReport.
type Captor struct {
	// ServiceURL is the base URL of the companion service (config: serviceUrl).
	ServiceURL string
	// PushEvents enables fire-and-forget POST {ServiceURL}/api/event.
	PushEvents bool
	// Token is the optional shared secret sent as "Authorization: Bearer".
	Token string
	// User is the assigned user this captor writes for (events are only sent
	// to users assigned to this plugin).
	User string
}

// CaptureScrobble handles a dispatched scrobble: Navidrome only dispatches
// scrobbles that already passed the threshold rule, so counted is always true.
// playedMs is unknown on this path (nil).
func (c *Captor) CaptureScrobble(req scrobbler.ScrobbleRequest) error {
	meta := lookupTrack(c.User, req.Track.ID)
	rec := scrobble.PlayRecord{
		TrackID:     req.Track.ID,
		Title:       req.Track.Title,
		Album:       req.Track.Album,
		Artist:      req.Track.Artist,
		Genre:       meta.Genre,
		AlbumID:     meta.AlbumID,
		AlbumYear:   meta.AlbumYear,
		Artists:     artistRefs(req.Track.Artists),
		DurationSec: req.Track.Duration,
		Counted:     true,
		PlayedAt:    req.Timestamp,
		Source:      "scrobble",
	}
	c.enrichAlbum(&rec)
	return c.capture(c.User, rec)
}

// CapturePlaybackReport handles a playback state report. On state=stopped we
// apply the 50%/240s threshold rule and record the verdict. Other states are
// session-state only (the caller stashes them in Cache), not play records.
func (c *Captor) CapturePlaybackReport(req scrobbler.PlaybackReportRequest) error {
	if req.State != "stopped" {
		return nil // starting|playing|paused|expired → cache session state only
	}
	meta := lookupTrack(c.User, req.Track.ID)
	rec := scrobble.PlayRecord{
		TrackID:     req.Track.ID,
		Title:       req.Track.Title,
		Album:       req.Track.Album,
		Artist:      req.Track.Artist,
		Genre:       meta.Genre,
		AlbumID:     meta.AlbumID,
		AlbumYear:   meta.AlbumYear,
		Artists:     artistRefs(req.Track.Artists),
		DurationSec: req.Track.Duration,
		PlayedMs:    &req.PositionMs,
		Counted:     scrobble.Counted(req.PositionMs, req.Track.Duration),
		PlayedAt:    req.Timestamp,
		PlayerName:  req.PlayerName,
		Source:      "report",
	}
	c.enrichAlbum(&rec)
	return c.capture(c.User, rec)
}

// capture stores one PlayRecord in KVStore (key play:<user>:<min>:<trackId>)
// and, when pushEvents is on, POSTs it to the companion service.
//
// Dedup: a single play fires both a scrobble and a stopped playback report,
// possibly with slightly different timestamps. PlayKey buckets by minute so
// both hit the same key. If a record already exists there, a "report" record
// (has playedMs, player name, real counted verdict) replaces a "scrobble" one,
// but a "scrobble" never replaces an existing "report" (and is not pushed). A
// report upgrading a scrobble IS pushed again; the service dedupes by the same
// minute bucket, preferring reports. Two events straddling a minute boundary
// get two keys (accepted trade-off). The plugin KV is the source of truth.
//
// Ordering (N-9): the push happens BEFORE the KV write and independently of
// it, so a full KVStore does not stop events reaching the service. A push
// failure is surfaced as scrobbler(retry_later) so Navidrome retries; the KV
// write is still attempted first-class (retries are idempotent: same key).
func (c *Captor) capture(user string, rec scrobble.PlayRecord) error {
	key := scrobble.PlayKey(user, rec.PlayedAt, rec.TrackID)
	if existing, ok, err := kvGet(key); err == nil && ok {
		var old scrobble.PlayRecord
		if json.Unmarshal(existing, &old) == nil && old.Source == "report" && rec.Source == "scrobble" {
			return nil // keep the more complete report record
		}
	}
	var pushErr error
	if c.PushEvents && c.ServiceURL != "" {
		pushErr = pushEvent(c.ServiceURL, c.Token, user, rec)
	}
	if err := kvSet(key, []byte(mustJSON(rec))); err != nil {
		return fmt.Errorf("kvstore set %s: %w", key, err)
	}
	if pushErr != nil {
		logWarn(fmt.Sprintf("push event: %v", pushErr))
		return scrobbler.ScrobblerErrorRetryLater
	}
	return nil
}

func mustJSON(r scrobble.PlayRecord) string {
	s, err := scrobble.MarshalPlay(r)
	if err != nil {
		return "{}"
	}
	return s
}

func artistRefs(refs []scrobbler.ArtistRef) []scrobble.ArtistRef {
	if len(refs) == 0 {
		return nil
	}
	out := make([]scrobble.ArtistRef, 0, len(refs))
	for _, r := range refs {
		out = append(out, scrobble.ArtistRef{ID: r.ID, Name: r.Name, MBID: r.MBID})
	}
	return out
}
