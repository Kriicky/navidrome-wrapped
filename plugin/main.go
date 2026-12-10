// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Command navidrome-wrapped is the wasm plugin: it captures every Navidrome
// play event (scrobble + playback report + now-playing), stores enriched
// PlayRecords in KVStore, pushes events to the companion Wrapped service,
// and rebuilds Wrapped/stats JSON on a scheduler cron.
//
// Build: GOOS=wasip1 GOARCH=wasm GOTOOLCHAIN=auto go build -o plugin.wasm ./plugin
// Package main — the whole plugin is one struct registered with the Go PDK.
package main

import (
	_ "time/tzdata" // wasip1 has no zoneinfo on disk: embed it for the timeZone setting

	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"
	"github.com/navidrome/navidrome/plugins/pdk/go/lifecycle"
	"github.com/navidrome/navidrome/plugins/pdk/go/pdk"
	"github.com/navidrome/navidrome/plugins/pdk/go/scheduler"
	"github.com/navidrome/navidrome/plugins/pdk/go/scrobbler"

	"navidrome-wrapped/plugin/internal/backfill"
	"navidrome-wrapped/plugin/internal/capture"
	"navidrome-wrapped/plugin/internal/push"
	"navidrome-wrapped/plugin/internal/scrobble"
	"navidrome-wrapped/plugin/internal/stats"
)

// kvMaxBytes mirrors manifest permissions.kvstore.maxSize (16MB).
const kvMaxBytes = 16 * 1024 * 1024

// bootstrapDelaySec is how long after init the one-time first rebuild runs (lets Navidrome finish starting).
const bootstrapDelaySec = 90

// fanOutStaggerSec spaces per-user rebuild tasks apart.
const fanOutStaggerSec = 20

// rebuildedKey marks that a full rebuild (history backfill done, snapshots, complete history
// push) finished without error for the user; it is never written before the backfill is done. Absent => the bootstrap task rebuilds them; present => it skips them.
func rebuildedKey(user string) string { return "meta:" + user + ":rebuiltAt" }

// fullSyncKey marks that the one-time post-backfill full history re-send has started.
func fullSyncKey(user string) string { return "meta:" + user + ":historyFullSync" }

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

// tzKey records the timeZone setting the user's snapshots were last built with.
func tzKey(user string) string { return "meta:" + user + ":timeZone" }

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

// serviceConfig reads serviceUrl, serviceToken and allowedCIDRs. ok=false means the URL failed
// the host allowlist; callers must skip pushing (the KV write still happens).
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
	return fn(&capture.Captor{ServiceURL: serviceURL, Token: token, PushEvents: pushEvents && hostOK, User: user})
}

// ---------------------------------------------------------------------------
// Lifecycle — nd_on_init: register schedules, log storage usage.
// ---------------------------------------------------------------------------

func (p *wrappedPlugin) OnInit() error {
	cron, ok := ndhost.ConfigGet("statsCron")
	if !ok || cron == "" {
		cron = "17 4 * * *"
	}
	_, err := ndhost.SchedulerScheduleRecurring(cron, `{"task":"rebuild"}`, "wrapped-stats")
	if err != nil {
		return fmt.Errorf("schedule stats cron: %w", err)
	}
	// Also schedule a monthly prune.
	_, err = ndhost.SchedulerScheduleRecurring("0 3 1 * *", `{"task":"prune"}`, "wrapped-prune")
	if err != nil {
		return fmt.Errorf("schedule prune cron: %w", err)
	}
	// First rebuild soon after startup, once per load: a fresh install otherwise waits for the
	// 04:17 cron before the service sees any snapshot or history. The "bootstrap" task only
	// rebuilds users that have never completed a rebuild (see rebuildedKey), so a routine
	// Navidrome restart costs one KV read per user instead of re-aggregating every history.
	if _, err := ndhost.SchedulerScheduleOneTime(bootstrapDelaySec, `{"task":"bootstrap"}`, "wrapped-bootstrap"); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("schedule bootstrap rebuild: %v", err)) // non-fatal: the cron still runs
	}
	pushUserList()
	used, err := ndhost.KVStoreGetStorageUsed()
	if err == nil {
		pdk.Log(pdk.LogInfo, fmt.Sprintf("navidrome-wrapped initialized; kvstore used %d bytes", used))
	} else {
		pdk.Log(pdk.LogInfo, "navidrome-wrapped initialized")
	}
	return nil
}

// ---------------------------------------------------------------------------
// Scheduler callback — nd_scheduler_callback: rebuild stats/Wrapped, prune.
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
	// N-9: prune early when the 16MB KVStore is >80% full.
	if used, err := ndhost.KVStoreGetStorageUsed(); err == nil && used > kvMaxBytes*8/10 {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("kvstore %d bytes used (>80%%); pruning early", used))
		if err := prune(); err != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("early prune: %v", err))
		}
	}
	if err := stats.SetTimeZone(configTimeZone()); err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("timeZone config: %v (using UTC)", err))
	}
	switch payload.Task {
	case "rebuild":
		return rebuild(payload.User)
	case "bootstrap":
		return bootstrap()
	case "history":
		// Follow-up of a rebuild that hit its per-run push cap: just continue the history push.
		if payload.User == "" {
			return errors.New("history task needs a user")
		}
		_, err := pushHistory(payload.User, mustRecords(payload.User))
		return err
	case "artwork":
		return runArtwork(payload.User)
	case "prune":
		return prune()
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

// bootstrap is the one-time post-startup rebuild: only users without a completed rebuild.
// Safe next to the cron: rebuild is idempotent (snapshots overwrite, history is deduped by the
// service and the watermark only moves forward).
func bootstrap() error {
	users, err := ndhost.UsersGetUsers()
	if err != nil {
		return err
	}
	var errs []error
	pushUserList()
	var pending []string
	tz := configTimeZone()
	for i, u := range users {
		// Artwork backfill for everyone on startup (idempotent: the service only lists ids still missing art).
		scheduleArtwork(u.UserName, int32(30+i*fanOutStaggerSec))
		_, synced, _ := ndhost.KVStoreGet(fullSyncKey(u.UserName))
		// A changed timeZone setting re-buckets every snapshot, so it forces one rebuild.
		lastTZ, tzOK, _ := ndhost.KVStoreGet(tzKey(u.UserName))
		tzSame := (tzOK && string(lastTZ) == tz) || (!tzOK && tz == "")
		if _, ok, err := ndhost.KVStoreGet(rebuildedKey(u.UserName)); err == nil && ok && backfillComplete(u.UserName) && synced && tzSame {
			continue
		}
		pending = append(pending, u.UserName)
	}
	errs = append(errs, fanOutRebuilds(pending)...)
	return errors.Join(errs...)
}

// fanOutRebuilds schedules one rebuild task per user instead of rebuilding them inline.
// Each scheduler callback has a hard host deadline (30s); a single backfill or history
// push can use most of it, so running users back to back in one callback let the deadline
// kill whoever came second (seen live: the second user never started). Tasks are staggered
// so they don't all start at once. If scheduling fails, that user is rebuilt inline as before.
func fanOutRebuilds(users []string) []error {
	var errs []error
	for i, u := range users {
		payload := fmt.Sprintf(`{"task":"rebuild","user":%s}`, jsonString(u))
		if _, err := ndhost.SchedulerScheduleOneTime(int32(1+i*fanOutStaggerSec), payload, "wrapped-user-"+u); err == nil {
			continue
		} else {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("schedule rebuild %s: %v (rebuilding inline)", u, err))
		}
		if err := rebuild(u); err != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("rebuild %s: %v", u, err))
			errs = append(errs, fmt.Errorf("%s: %w", u, err))
		}
	}
	return errs
}

// backfillComplete reports whether the user's scrobble-history import finished (marker done).
func backfillComplete(user string) bool {
	st, ok := (&backfill.Backfiller{Store: backfill.HostStore{}}).LoadState(user)
	return ok && st.Done
}

func mustRecords(user string) []scrobble.PlayRecord {
	recs, err := listPlays(user)
	if err != nil {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("list plays %s: %v", user, err))
	}
	return recs
}

func rebuild(user string) error {
	if user == "" {
		pushUserList()
		users, err := ndhost.UsersGetUsers()
		if err != nil {
			return err
		}
		// P-10: one failing user must not starve the rest: each user gets its own
		// scheduled task (and its own callback deadline).
		names := make([]string, 0, len(users))
		for _, u := range users {
			names = append(names, u.UserName)
		}
		return errors.Join(fanOutRebuilds(names)...)
	}
	// Backfill first (before aggregation and the history push, so both see the imported
	// history). It is bounded per run and resumable via the meta:<user>:backfill marker.
	backfillDone := false
	switch done, err := runBackfill(user); {
	case err != nil:
		// Continue with what we have, but do not mark the rebuild complete: the next
		// cron/bootstrap resumes the backfill from its persisted cursor.
		pdk.Log(pdk.LogWarn, fmt.Sprintf("backfill %s: %v", user, err))
	case !done:
		// More history remains: finish it in a follow-up run before aggregating, so we do not
		// publish snapshots/history built from a partial import.
		if _, serr := ndhost.SchedulerScheduleOneTime(10, fmt.Sprintf(`{"task":"rebuild","user":%s}`, jsonString(user)), "wrapped-backfill-"+user); serr != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("schedule backfill follow-up: %v (next rebuild continues)", serr))
		}
		return nil
	default:
		backfillDone = true
	}
	// Aggregate all of the user's play records → WrappedReport (year) +
	// StatsSummary (all-time), store both in KVStore, push both to the service.
	recs, err := listPlays(user)
	if err != nil {
		return err
	}
	serviceURL, token, hostOK := serviceConfig()
	now := time.Now().Unix()

	// Wrapped reports: the current year plus every year that has records (bounded by the data).
	// Push is attempted even if the KV write fails (full store, N-9); errors are collected.
	var errs []error
	for _, year := range stats.YearsWithRecords(recs, fmt.Sprintf("%d", time.Now().In(stats.Loc).Year())) {
		wrapped, err := stats.Aggregate(user, year, recs, 10, now)
		if err != nil {
			errs = append(errs, fmt.Errorf("aggregate wrapped %s: %w", year, err))
			continue
		}
		wrappedJSON, err := json.Marshal(wrapped)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if err := ndhost.KVStoreSet(scrobble.WrappedKey(user, year), wrappedJSON); err != nil {
			errs = append(errs, err)
		}
		if hostOK {
			if err := push.Snapshot(serviceURL, token, user, year, "wrapped", string(wrappedJSON)); err != nil {
				errs = append(errs, err)
			}
		}
	}

	// Live stats for all-time (dashboard).
	summary, err := stats.BuildStats(user, "all-time", recs, 10, now)
	if err != nil {
		return errors.Join(append(errs, fmt.Errorf("build stats %s: %w", user, err))...)
	}
	summaryJSON, err := json.Marshal(summary)
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	if err := ndhost.KVStoreSet(scrobble.StatsKey(user, "all-time"), summaryJSON); err != nil {
		errs = append(errs, err)
	}
	if hostOK {
		if err := push.Snapshot(serviceURL, token, user, "all-time", "stats", string(summaryJSON)); err != nil {
			errs = append(errs, err)
		}
	}
	// Full play history to the service (bounded per run; the watermark resumes next time).
	more, err := pushHistory(user, recs)
	if err != nil {
		errs = append(errs, err)
	}
	// Fill in missing cover art (artists, history-imported albums/tracks) in its own task and deadline.
	if hostOK {
		scheduleArtwork(user, 15)
	}
	if len(errs) == 0 && !more && backfillDone {
		if err := ndhost.KVStoreSet(rebuildedKey(user), []byte(fmt.Sprintf("%d", now))); err != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("mark rebuilt %s: %v", user, err))
		}
		if err := ndhost.KVStoreSet(tzKey(user), []byte(configTimeZone())); err != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("mark time zone %s: %v", user, err))
		}
	}
	return errors.Join(errs...)
}

// pushHistory pushes the user's not-yet-acknowledged play records to POST /api/events.
// more=true means the per-run cap was hit and a follow-up "history" task was scheduled.
// An old service without the endpoint (404) is logged and skipped without failing.
func pushHistory(user string, recs []scrobble.PlayRecord) (more bool, err error) {
	if v, ok := ndhost.ConfigGet("pushEvents"); ok && v != "true" {
		return false, nil
	}
	serviceURL, token, hostOK := serviceConfig()
	if !hostOK {
		return false, nil
	}
	// One-time full re-sync once the backfill is complete. A backfill run killed by the host
	// deadline can seed records without lowering the push watermark (seen live), leaving them
	// in the KVStore but never sent. Resetting the watermark once re-sends everything; the
	// service dedupes, and the watermark then advances batch by batch as usual.
	if backfillComplete(user) {
		if _, ok, kerr := ndhost.KVStoreGet(fullSyncKey(user)); kerr == nil && !ok {
			if serr := ndhost.KVStoreSet(push.WatermarkKey(user), []byte("0")); serr != nil {
				pdk.Log(pdk.LogWarn, fmt.Sprintf("history %s: reset watermark: %v", user, serr))
			} else if serr := ndhost.KVStoreSet(fullSyncKey(user), []byte(strconv.FormatInt(time.Now().Unix(), 10))); serr != nil {
				pdk.Log(pdk.LogWarn, fmt.Sprintf("history %s: full-sync marker: %v", user, serr))
			} else {
				pdk.Log(pdk.LogInfo, fmt.Sprintf("history %s: backfill complete, re-sending full history once", user))
			}
		}
	}
	st, err := push.PushHistory(backfill.HostStore{}, serviceURL, token, user, recs, time.Now)
	if st.Unsupported {
		pdk.Log(pdk.LogWarn, "history push skipped: service has no /api/events (upgrade the companion service)")
		return false, nil
	}
	if st.Batches > 0 {
		pdk.Log(pdk.LogInfo, fmt.Sprintf("history %s: %d batches, sent %d (new %d, dup %d, rejected %d), more=%v",
			user, st.Batches, st.Sent, st.Accepted, st.Duplicates, st.Rejected, st.More))
	}
	if err != nil {
		return false, err
	}
	if st.More {
		id := followUpID("wrapped-history-" + user)
		if _, serr := ndhost.SchedulerScheduleOneTime(30, fmt.Sprintf(`{"task":"history","user":%s}`, jsonString(user)), id); serr != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("schedule history follow-up: %v (next rebuild continues)", serr))
		}
	}
	return st.More, nil
}

// configTimeZone is the plugin's timeZone config (IANA name, e.g. America/New_York; "" = UTC).
func configTimeZone() string {
	v, _ := ndhost.ConfigGet("timeZone")
	return v
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// retainDays is the configured retention (default 730, min 30).
func retainDays() int64 {
	d := int64(730)
	if v, ok := ndhost.ConfigGetInt("retainDays"); ok {
		d = v
	}
	if d < 30 {
		d = 30
	}
	return d
}

// runBackfill advances the user's scrobble-history import by one bounded step. done=true means
// the history is fully imported (marker final). When it adds records older than the history
// push watermark, the watermark is lowered so they are pushed too.
func runBackfill(user string) (done bool, err error) {
	store := backfill.HostStore{}
	b := &backfill.Backfiller{
		Retriever:      backfill.HostRetriever{},
		Resolver:       backfill.SubsonicResolver{Username: user},
		Store:          store,
		MinTimestamp:   time.Now().Unix() - retainDays()*86400,
		StorageUsed:    ndhost.KVStoreGetStorageUsed,
		StorageCeiling: kvMaxBytes * 6 / 10,
	}
	res, err := b.Run(user)
	if res.MinAdded > 0 {
		if lerr := push.LowerWatermark(store, user, res.MinAdded); lerr != nil {
			pdk.Log(pdk.LogWarn, fmt.Sprintf("backfill %s: lower push watermark: %v", user, lerr))
			if err == nil {
				err = lerr
			}
		}
	}
	if res.Skipped > 0 {
		pdk.Log(pdk.LogWarn, fmt.Sprintf("backfill %s: KV budget: skipped the %d oldest scrobbles (keeping the newest)", user, res.Skipped))
	}
	if res.Seeded > 0 || res.Existing > 0 || res.Unresolved > 0 || !res.Done || err != nil {
		pdk.Log(pdk.LogInfo, fmt.Sprintf("backfill %s: seeded %d (existing %d, unresolved %d), cursor %d, done=%v",
			user, res.Seeded, res.Existing, res.Unresolved, res.Cursor, res.Done))
	}
	return res.Done, err
}

func listPlays(user string) ([]scrobble.PlayRecord, error) {
	keys, err := ndhost.KVStoreList(scrobble.PlayPrefix(user))
	if err != nil {
		return nil, err
	}
	out := make([]scrobble.PlayRecord, 0, len(keys))
	for _, k := range keys {
		val, exists, err := ndhost.KVStoreGet(k)
		if err != nil || !exists {
			continue
		}
		rec, err := scrobble.UnmarshalPlay(string(val))
		if err != nil {
			continue
		}
		out = append(out, rec)
	}
	return out, nil
}

func sumPlayedMs(recs []scrobble.PlayRecord) int64 {
	var total int64
	for _, r := range recs {
		if r.PlayedMs != nil {
			total += *r.PlayedMs
		} else if r.DurationSec > 0 {
			total += int64(r.DurationSec * 1000)
		}
	}
	return total
}

func prune() error {
	retainDays := retainDays()
	// cutoff = now - retainDays*86400. time.Now() works on wasip1 (the PDK
	// has no Now() fn, but Go's time package is available in the sandbox).
	cutoff := time.Now().Unix() - retainDays*86400
	users, err := ndhost.UsersGetUsers()
	if err != nil {
		return err
	}
	for _, u := range users {
		prefix := scrobble.PlayPrefix(u.UserName)
		keys, err := ndhost.KVStoreList(prefix)
		if err != nil {
			return err
		}
		for _, k := range keys {
			// play:<user>:<ts>:<trackId>; user is percent-escaped so the
			// prefix is unambiguous. Skip (never delete) anything whose time
			// segment isn't numeric (P-3 defensive).
			seg, ok := scrobble.PlayKeyTimeSeg(k, prefix)
			if !ok {
				continue
			}
			// Minute bucket → seconds; legacy second-granularity keys
			// (> ~1e10) are already seconds (N-7).
			if scrobble.KeyTimeSeconds(seg) < cutoff {
				if err := ndhost.KVStoreDelete(k); err != nil {
					return err
				}
			}
		}
	}
	return nil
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
