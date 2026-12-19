// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Package capture turns Navidrome scrobbler events (Scrobble/PlaybackReport/
// NowPlaying requests) into enriched PlayRecords and pushes them to the
// companion Wrapped service over HTTP (when pushEvents is enabled). The
// service stores every play; the plugin keeps only a small retry outbox.
package capture

import (
	"fmt"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"
	"github.com/navidrome/navidrome/plugins/pdk/go/pdk"
	"github.com/navidrome/navidrome/plugins/pdk/go/scrobbler"

	"navidrome-wrapped/plugin/internal/outbox"
	"navidrome-wrapped/plugin/internal/push"
	"navidrome-wrapped/plugin/internal/scrobble"
)

// Host-call seams (overridden in tests).
var (
	outboxStore  outbox.Store = outbox.HostStore{}
	subsonicCall              = ndhost.SubsonicAPICall
	subsonicRaw               = ndhost.SubsonicAPICallRaw
	cacheGet                  = ndhost.CacheGetString
	cacheSet                  = ndhost.CacheSetString
	pushEvent                 = push.Event
	logWarn                   = func(m string) { pdk.Log(pdk.LogWarn, m) }
)

// Captor writes play records and pushes events. main.go constructs one per
// plugin load; handlers call CaptureScrobble / CapturePlaybackReport.
type Captor struct {
	// ServiceURL is the base URL of the companion service (config: serviceUrl).
	ServiceURL string
	// PushEvents enables POST {ServiceURL}/api/event; with it off, plays are not recorded at all.
	PushEvents bool
	// Token is the optional shared secret sent as "Authorization: Bearer".
	Token string
	// User is the assigned user this captor writes for (events are only sent
	// to users assigned to this plugin).
	User string
	// OnQueued is called after a play was parked in the outbox (main schedules a flush task).
	OnQueued func()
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

// capture pushes one PlayRecord to the companion service (the single source of truth for plays).
// Nothing is stored in the plugin's KVStore on success. When the push fails, the play is parked in
// the outbox (KVStore, bounded; see package outbox) and a flush is scheduled, and Navidrome is told
// the scrobble succeeded: the plugin owns the retry now, and a retryable error would only make
// Navidrome re-send the same play on its own schedule (then discard it as "unrecoverable" once its
// retries run out). Only when even the outbox write fails is retry_later returned.
//
// Dedup: a single play fires both a scrobble and a stopped playback report, possibly with slightly
// different timestamps. Both are pushed; the service dedupes per (user, track, minute) and keeps the
// report (it knows playedMs). The outbox applies the same rule to queued entries.
func (c *Captor) capture(user string, rec scrobble.PlayRecord) error {
	if !c.PushEvents || c.ServiceURL == "" {
		return nil // pushing is off or the service URL was rejected: there is nowhere to record the play
	}
	pushErr := pushEvent(c.ServiceURL, c.Token, user, rec)
	if pushErr == nil {
		return nil
	}
	logWarn(fmt.Sprintf("push event failed, queueing in outbox: %v", pushErr))
	if err := outbox.Enqueue(outboxStore, user, rec, logWarn); err != nil {
		logWarn(fmt.Sprintf("outbox enqueue failed: %v", err))
		return scrobbler.ScrobblerErrorRetryLater
	}
	if c.OnQueued != nil {
		c.OnQueued()
	}
	return nil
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
