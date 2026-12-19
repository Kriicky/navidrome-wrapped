// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Command navidrome-wrapped is the wasm plugin: it captures every Navidrome
// play event (scrobble + playback report) and pushes it to the companion Wrapped
// service, which stores every play in its events.jsonl and computes all stats,
// Wrapped reports and snapshots from that (the single source of truth).
//
// The plugin's own KVStore is only a small retry outbox: a play whose push fails
// is parked under outbox:<user>:<minute>:<trackId> and re-sent in batches by a
// scheduled task (see internal/outbox). Plugin versions before 0.2.0 kept
// every play in the KVStore; those legacy play:* rows are drained through the
// same flush and the other legacy keys are deleted by the maintenance task.
//
// Build: GOOS=wasip1 GOARCH=wasm GOTOOLCHAIN=auto go build -o plugin.wasm ./plugin
// Package main: the whole plugin is one struct registered with the Go PDK.
package main

import (
	"encoding/json"
	"fmt"
	"time"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"
	"github.com/navidrome/navidrome/plugins/pdk/go/lifecycle"
	"github.com/navidrome/navidrome/plugins/pdk/go/pdk"
	"github.com/navidrome/navidrome/plugins/pdk/go/scheduler"
	"github.com/navidrome/navidrome/plugins/pdk/go/scrobbler"

	"navidrome-wrapped/plugin/internal/capture"
	"navidrome-wrapped/plugin/internal/outbox"
	"navidrome-wrapped/plugin/internal/push"
	"navidrome-wrapped/plugin/internal/scrobble"
)

// bootstrapDelaySec is how long after init the first maintenance run happens (lets Navidrome finish starting).
const bootstrapDelaySec = 90

// outboxCron flushes the outbox when a one-off flush could not (cheap: one KVStore list when it is empty).
const outboxCron = "*/5 * * * *"

// outboxFlushDelaySec is the delay of the flush task scheduled right after a play was queued.
const outboxFlushDelaySec = 30

// fanOutStaggerSec spaces per-user artwork tasks apart.
const fanOutStaggerSec = 20

// legacyKVPrefixes are keys written by plugin versions before 0.2.0 that nothing reads any more
// (precomputed reports, rebuild/backfill/watermark markers). The maintenance task deletes them. The
// play:* rows are NOT here: the outbox flush sends them to the service before deleting each one.
var legacyKVPrefixes = []string{"wrapped:", "stats:", "meta:"}

// currentScheduleID is the ID of the scheduler callback being run ("" outside one).
var currentScheduleID string

// followUpID returns the ID for a follow-up of task `base` scheduled from inside a callback.
// Navidrome frees a one-time task's ID only after its callback returns, so a task can never
// re-schedule itself under its own ID ("already exists"): follow-ups alternate between two IDs.
func followUpID(base string) string {
	if currentScheduleID == base+"-a" {
		return base + "-b"
	}
	return base + "-a"
}

type wrappedPlugin struct{}

// ---------------------------------------------------------------------------
// Scrobbler capability — the four required exports.
// ---------------------------------------------------------------------------

// IsAuthorized is exported as nd_scrobbler_is_authorized. Server-side user
// assignment (plugin.users.allows) is checked FIRST by Navidrome; this is
// the plugin-side gate. We have no external auth to check, so every assigned
// user is authorized.
func (p *wrappedPlugin) IsAuthorized(req scrobbler.IsAuthorizedRequest) (bool, error) {
	return true, nil
}

// NowPlaying is exported as nd_scrobbler_now_playing. req.Position is seconds
// (int32). Used only for Cache session state + the companion service's live
// "now playing" — never for counting.
func (p *wrappedPlugin) NowPlaying(req scrobbler.NowPlayingRequest) error {
	session := map[string]any{
		"username":  req.Username,
		"trackId":   req.Track.ID,
		"title":     req.Track.Title,
		"artist":    req.Track.Artist,
		"album":     req.Track.Album,
		"position":  req.Position,
		"timestamp": 0, // not in the PDK struct; filled below
	}
	body, err := json.Marshal(session)
	if err != nil {
		return err
	}
	// session:<user>:now — single key per user; now-playing is per-user.
	return ndhost.CacheSetString(scrobble.SessionKey(req.Username, "now"), string(body), 7200)
}

// Scrobble is exported as nd_scrobbler_scrobble. Navidrome only dispatches
// scrobbles that already passed the threshold rule, so counted=true here.
func (p *wrappedPlugin) Scrobble(req scrobbler.ScrobbleRequest) error {
	return withCaptor(req.Username, func(c *capture.Captor) error {
		return c.CaptureScrobble(req)
	})
}

// PlaybackReport is exported as nd_scrobbler_playback_report. state ∈
// starting|playing|paused|stopped|expired. On "stopped" we apply the
// 50%/240s rule and write the record with counted=<verdict>.
func (p *wrappedPlugin) PlaybackReport(req scrobbler.PlaybackReportRequest) error {
	return withCaptor(req.Username, func(c *capture.Captor) error {
		return c.CapturePlaybackReport(req)
	})
}

// serviceConfig reads serviceUrl + serviceToken. ok=false means the URL failed
// the host allowlist; callers must skip pushing.
func serviceConfig() (serviceURL, token string, ok bool) {
	serviceURL, found := ndhost.ConfigGet("serviceUrl")
	if !found || serviceURL == "" {
		serviceURL = "http://127.0.0.1:8787"
	}
	token, _ = ndhost.ConfigGet("serviceToken")
	cidrs, _ := ndhost.ConfigGet("allowedCIDRs")
	if err := push.SetAllowedCIDRs(cidrs); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("allowedCIDRs config: %v (keeping previous setting)", err))
	}
	if err := push.ValidateServiceURL(serviceURL); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("push disabled: %v", err))
		return serviceURL, token, false
	}
	return serviceURL, token, true
}

// withCaptor builds a per-user Captor from plugin config and runs fn.
// Config keys: serviceUrl (default http://127.0.0.1:8787, host-allowlisted),
// serviceToken (optional bearer token), pushEvents (default true).
func withCaptor(user string, fn func(*capture.Captor) error) error {
	serviceURL, token, hostOK := serviceConfig()
	pushEvents := true // default; config may override via manifest default
	if v, ok := ndhost.ConfigGet("pushEvents"); ok {
		pushEvents = v == "true"
	}
	return fn(&capture.Captor{
		ServiceURL: serviceURL, Token: token, PushEvents: pushEvents && hostOK, User: user,
		OnQueued: func() { scheduleOutboxFlush(outboxFlushDelaySec) },
	})
}

// scheduleOutboxFlush queues a one-off outbox flush. "Already scheduled" is the expected answer
// while an earlier one is pending, so it is not logged; the cron is the safety net either way.
func scheduleOutboxFlush(delaySec int32) {
	_, _ = ndhost.SchedulerScheduleOneTime(delaySec, `{"task":"outbox"}`, followUpID("wrapped-outbox"))
}

// ---------------------------------------------------------------------------
// Lifecycle: nd_on_init registers the schedules.
// ---------------------------------------------------------------------------

func (p *wrappedPlugin) OnInit() error {
	// statsCron (config, default 04:17 daily) now drives the nightly maintenance task.
	cron, ok := ndhost.ConfigGet("statsCron")
	if !ok || cron == "" {
		cron = "17 4 * * *"
	}
	if _, err := ndhost.SchedulerScheduleRecurring(cron, `{"task":"maintenance"}`, "wrapped-stats"); err != nil {
		return fmt.Errorf("schedule maintenance cron: %w", err)
	}
	if _, err := ndhost.SchedulerScheduleRecurring(outboxCron, `{"task":"outbox"}`, "wrapped-outbox-cron"); err != nil {
		return fmt.Errorf("schedule outbox cron: %w", err)
	}
	// First maintenance soon after startup (user list, artwork backfill, legacy cleanup), and a first
	// flush so plays queued before a restart (or legacy play:* rows) do not wait for the cron.
	if _, err := ndhost.SchedulerScheduleOneTime(bootstrapDelaySec, `{"task":"maintenance"}`, "wrapped-bootstrap"); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("schedule bootstrap maintenance: %v", err)) // non-fatal: the cron still runs
	}
	if _, err := ndhost.SchedulerScheduleOneTime(20, `{"task":"outbox"}`, "wrapped-outbox-boot"); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("schedule boot outbox flush: %v", err))
	}
	pushUserList()
	if used, err := ndhost.KVStoreGetStorageUsed(); err == nil {
		pdk.Log(pdk.LogInfo, fmt.Sprintf("navidrome-wrapped initialized; kvstore used %d bytes (outbox only)", used))
	} else {
		pdk.Log(pdk.LogInfo, "navidrome-wrapped initialized")
	}
	return nil
}

// ---------------------------------------------------------------------------
// Scheduler callback: nd_scheduler_callback.
// ---------------------------------------------------------------------------

func (p *wrappedPlugin) OnCallback(req scheduler.SchedulerCallbackRequest) error {
	var payload struct {
		Task string `json:"task"`
		User string `json:"user"`
	}
	if err := json.Unmarshal([]byte(req.Payload), &payload); err != nil {
		return fmt.Errorf("scheduler payload: %w", err)
	}
	currentScheduleID = req.ScheduleID
	switch payload.Task {
	case "outbox":
		return flushOutbox()
	case "maintenance", "bootstrap", "rebuild":
		// "bootstrap"/"rebuild" are the names schedules had before 0.2.0 (a task persisted by
		// an older version may still fire once): there is nothing to rebuild any more, only maintenance.
		return maintenance(payload.User)
	case "artwork":
		return runArtwork(payload.User)
	case "history", "prune":
		return nil // retired tasks (history push, KV pruning): the service holds the history now
	default:
		return fmt.Errorf("unknown scheduler task %q", payload.Task)
	}
}

// pushUserList pushes the full Navidrome user list to the service so users
// with no plays are visible. Failures are logged and ignored (non-critical).
func pushUserList() {
	users, err := ndhost.UsersGetUsers()
	if err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("push user list: get users: %v", err))
		return
	}
	serviceURL, token, hostOK := serviceConfig()
	if !hostOK {
		return
	}
	list := make([]push.UserInfo, 0, len(users))
	for _, u := range users {
		list = append(list, push.UserInfo{Username: u.UserName, Name: u.Name, IsAdmin: u.IsAdmin})
	}
	if err := push.Users(serviceURL, token, list); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("push user list: %v", err))
	}
}

// maintenance is the nightly (and post-startup) housekeeping: refresh the service's user list, queue the
// per-user artwork backfill (one task per user: each scheduler callback has a hard 30s deadline), schedule a
// flush and delete the keys older plugin versions left in the KVStore. The service computes every stat itself,
// so there is nothing to aggregate here. user != "" (a legacy per-user rebuild task) only queues that user's artwork.
func maintenance(user string) error {
	if user != "" {
		scheduleArtwork(user, 15)
		return nil
	}
	pushUserList()
	users, err := ndhost.UsersGetUsers()
	if err != nil {
		return err
	}
	for i, u := range users {
		// Artwork backfill for everyone (idempotent: the service only lists ids still missing art).
		scheduleArtwork(u.UserName, int32(30+i*fanOutStaggerSec))
	}
	scheduleOutboxFlush(5)
	for _, prefix := range legacyKVPrefixes {
		if n, err := ndhost.KVStoreDeleteByPrefix(prefix); err != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("delete legacy kv keys %s*: %v", prefix, err))
		} else if n > 0 {
			pdk.Log(pdk.LogInfo, fmt.Sprintf("deleted %d legacy kv keys %s*", n, prefix))
		}
	}
	return nil
}

// flushOutbox re-sends parked plays (and any legacy play:* rows) to the service in batches. A failed send
// leaves the entries in place for the next run (the cron fires every few minutes); when the run only ran out of
// time budget, a follow-up is scheduled.
func flushOutbox() error {
	store := outbox.HostStore{}
	if outbox.Pending(store) == 0 {
		return nil
	}
	serviceURL, token, ok := serviceConfig()
	if !ok {
		return nil
	}
	send := func(payloads []string) (push.BatchResult, error) { return push.Events(serviceURL, token, payloads) }
	res, err := outbox.Flush(store, send, outbox.DefaultBudget, time.Now)
	if res.Sent > 0 || res.Dropped > 0 || err != nil {
		pdk.Log(pdk.LogInfo, fmt.Sprintf("outbox: sent %d (new %d, dup %d, rejected %d; legacy %d), dropped %d unreadable, more=%v, err=%v",
			res.Sent, res.Accepted, res.Duplicates, res.Rejected, res.Legacy, res.Dropped, res.More, err))
	}
	if res.More {
		scheduleOutboxFlush(10)
	}
	return err
}

// ---------------------------------------------------------------------------
// Registration.
// ---------------------------------------------------------------------------

func init() {
	scrobbler.Register(&wrappedPlugin{})
	lifecycle.Register(&wrappedPlugin{})
	scheduler.Register(&wrappedPlugin{})
}

func main() {}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
