// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package main

import (
	"errors"
	"fmt"
	"time"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"
	"github.com/navidrome/navidrome/plugins/pdk/go/pdk"

	"navidrome-wrapped/plugin/internal/capture"
	"navidrome-wrapped/plugin/internal/push"
)

const (
	// artBudget keeps one artwork run inside the host's 30s scheduler-callback deadline. A single
	// lookup can still take many seconds (an artist image fetched from an external agent), which is
	// why the follow-up is scheduled up front (see runArtwork).
	artBudget = 12 * time.Second
	// artWantedBatch is how many ids are requested per round; artPostBatch how many covers per POST
	// (up to ~130 KB base64 each, under the service's 1 MiB body limit).
	artWantedBatch = 24
	artPostBatch   = 3
	// artFollowUpSec is the delay before the next run; longer than the 30s deadline, so a run the
	// host kills is continued by the follow-up it scheduled before starting work.
	artFollowUpSec = 40
)

// scheduleArtwork queues an artwork run for user (one pending task per user).
func scheduleArtwork(user string, delaySec int32) {
	payload := fmt.Sprintf(`{"task":"artwork","user":%s}`, jsonString(user))
	if _, err := ndhost.SchedulerScheduleOneTime(delaySec, payload, "wrapped-art-"+user); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("schedule artwork %s: %v", user, err))
	}
}

// runArtwork fills in cover art the dashboard shows as placeholders: it asks the service which ids
// lack art, resolves each through Navidrome (getSong → getCoverArt) and posts the thumbnails back.
// Ids without art in Navidrome are reported as misses so they are not asked for again. Bounded by
// artBudget; schedules a follow-up while ids remain.
func runArtwork(user string) error {
	serviceURL, token, ok := serviceConfig()
	if !ok || user == "" {
		return nil
	}
	start := time.Now()
	// Schedule the continuation first: if the host deadline kills this run mid-lookup, nothing after
	// this line runs, and without it the backfill would stall until the nightly rebuild.
	next := followUpID("wrapped-art-" + user)
	_, schedErr := ndhost.SchedulerScheduleOneTime(artFollowUpSec, fmt.Sprintf(`{"task":"artwork","user":%s}`, jsonString(user)), next)
	res := &capture.ArtResolver{User: user}
	var pending []push.ArtItem
	sent, missed := 0, 0
	flush := func() error {
		if len(pending) == 0 {
			return nil
		}
		err := push.Artwork(serviceURL, token, pending)
		pending = pending[:0]
		return err
	}
	more := false
	for rounds := 0; ; rounds++ {
		if time.Since(start) > artBudget {
			more = true
			break
		}
		items, err := push.ArtworkWanted(serviceURL, token, user, artWantedBatch)
		if err != nil {
			var se *push.StatusError
			if errors.As(err, &se) && se.Code == 404 {
				_ = ndhost.SchedulerCancelSchedule(next)
				return nil // older service without the endpoint
			}
			return fmt.Errorf("artwork wanted: %w", err)
		}
		if len(items) == 0 {
			break
		}
		progress := 0
		for _, it := range items {
			if time.Since(start) > artBudget {
				more = true
				break
			}
			thumb, err := res.Resolve(it.Kind, it.TrackID)
			if errors.Is(err, capture.ErrNoSong) {
				continue // track gone or transient: leave it for a later run
			}
			progress++
			if thumb == "" {
				pending = append(pending, push.ArtItem{IDs: []string{it.ArtID}, Thumb: nil})
				missed++
			} else {
				t := thumb
				pending = append(pending, push.ArtItem{IDs: []string{it.ArtID}, Thumb: &t})
				sent++
			}
			if len(pending) >= artPostBatch {
				if err := flush(); err != nil {
					return fmt.Errorf("artwork post: %w", err)
				}
			}
		}
		if err := flush(); err != nil {
			return fmt.Errorf("artwork post: %w", err)
		}
		if more {
			break
		}
		if progress == 0 {
			break // only unresolvable tracks left: stop instead of asking for the same ids again
		}
	}
	if sent+missed > 0 {
		pdk.Log(pdk.LogInfo, fmt.Sprintf("artwork %s: %d covers, %d without art, more=%v", user, sent, missed, more))
	}
	if !more && schedErr == nil {
		// Done: drop the continuation scheduled at the start (best effort; a spare run finds nothing to do).
		_ = ndhost.SchedulerCancelSchedule(next)
	}
	return nil
}
