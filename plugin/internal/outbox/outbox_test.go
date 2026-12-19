// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package outbox

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"navidrome-wrapped/plugin/internal/push"
	"navidrome-wrapped/plugin/internal/scrobble"
)

type fakeKV struct {
	m       map[string][]byte
	deleted []string
}

func newKV() *fakeKV { return &fakeKV{m: map[string][]byte{}} }

func (f *fakeKV) Get(k string) ([]byte, bool, error) { v, ok := f.m[k]; return v, ok, nil }
func (f *fakeKV) Set(k string, v []byte) error       { f.m[k] = v; return nil }
func (f *fakeKV) Delete(k string) error              { delete(f.m, k); f.deleted = append(f.deleted, k); return nil }
func (f *fakeKV) List(prefix string) ([]string, error) {
	var out []string
	for k := range f.m {
		if strings.HasPrefix(k, prefix) {
			out = append(out, k)
		}
	}
	return out, nil
}
func (f *fakeKV) GetMany(keys []string) (map[string][]byte, error) {
	out := map[string][]byte{}
	for _, k := range keys {
		if v, ok := f.m[k]; ok {
			out[k] = v
		}
	}
	return out, nil
}

func play(track string, at int64, src string) scrobble.PlayRecord {
	return scrobble.PlayRecord{TrackID: track, Title: "T " + track, PlayedAt: at, Counted: true, Source: src}
}

func TestKeyRoundTrip(t *testing.T) {
	k := Key("al:ice%", 61*60+5, "t:1")
	if !strings.HasPrefix(k, "outbox:") {
		t.Fatal(k)
	}
	user, minute, ok := parseKey(Prefix, k)
	if !ok || user != "al:ice%" || minute != 61 {
		t.Errorf("parse(%q) = %q %d %v", k, user, minute, ok)
	}
	if _, _, ok := parseKey(Prefix, "outbox:nope"); ok {
		t.Error("malformed key accepted")
	}
}

func TestEnqueueStoresAndStripsThumb(t *testing.T) {
	kv := newKV()
	r := play("a", 1000, "scrobble")
	r.ArtworkThumb = strings.Repeat("x", 30000)
	if err := Enqueue(kv, "u", r, nil); err != nil {
		t.Fatal(err)
	}
	if len(kv.m) != 1 {
		t.Fatalf("entries = %d", len(kv.m))
	}
	for _, v := range kv.m {
		if len(v) > 500 {
			t.Errorf("entry is %d bytes", len(v))
		}
	}
}

func TestEnqueueReportBeatsScrobbleInSameMinute(t *testing.T) {
	kv := newKV()
	Enqueue(kv, "u", play("a", 1010, "report"), nil)
	Enqueue(kv, "u", play("a", 1000, "scrobble"), nil)
	if len(kv.m) != 1 {
		t.Fatalf("entries = %d", len(kv.m))
	}
	for _, v := range kv.m {
		if !strings.Contains(string(v), `"source":"report"`) {
			t.Errorf("report was replaced: %s", v)
		}
	}
	// ...and a report replaces a queued scrobble.
	kv = newKV()
	Enqueue(kv, "u", play("a", 1000, "scrobble"), nil)
	Enqueue(kv, "u", play("a", 1010, "report"), nil)
	for _, v := range kv.m {
		if !strings.Contains(string(v), `"source":"report"`) {
			t.Errorf("scrobble not upgraded: %s", v)
		}
	}
}

func TestEnqueueBoundsQueueDroppingOldest(t *testing.T) {
	kv := newKV()
	var warns []string
	for i := 0; i < MaxEntries+25; i++ {
		if err := Enqueue(kv, "u", play(fmt.Sprintf("t%d", i), int64(60*(i+1)), "scrobble"), func(m string) { warns = append(warns, m) }); err != nil {
			t.Fatal(err)
		}
	}
	keys, _ := kv.List(Prefix)
	if len(keys) != MaxEntries {
		t.Fatalf("entries = %d, want %d", len(keys), MaxEntries)
	}
	if _, ok := kv.m[Key("u", 60, "t0")]; ok {
		t.Error("oldest entry survived")
	}
	if _, ok := kv.m[Key("u", int64(60*(MaxEntries+25)), fmt.Sprintf("t%d", MaxEntries+24))]; !ok {
		t.Error("newest entry was dropped")
	}
	if len(warns) == 0 || !strings.Contains(warns[0], "dropped") {
		t.Errorf("no drop warning: %v", warns)
	}
}

type batches struct {
	calls [][]string
	err   error
}

func (b *batches) send(p []string) (push.BatchResult, error) {
	if b.err != nil {
		return push.BatchResult{}, b.err
	}
	b.calls = append(b.calls, p)
	return push.BatchResult{Accepted: len(p)}, nil
}

func TestFlushSendsOnceThenDeletes(t *testing.T) {
	kv := newKV()
	Enqueue(kv, "alice", play("a", 6000, "scrobble"), nil)
	Enqueue(kv, "bob", play("b", 3000, "report"), nil)
	b := &batches{}
	res, err := Flush(kv, b.send, 0, nil)
	if err != nil || res.Sent != 2 || res.More {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if len(b.calls) != 1 || len(b.calls[0]) != 2 {
		t.Fatalf("batches = %v", b.calls)
	}
	// oldest first, username injected from the key
	if !strings.Contains(b.calls[0][0], `"username":"bob"`) || !strings.Contains(b.calls[0][1], `"username":"alice"`) {
		t.Errorf("payloads = %v", b.calls[0])
	}
	if len(kv.m) != 0 {
		t.Errorf("entries left after a successful flush: %v", kv.m)
	}
}

func TestFlushKeepsEntriesWhenServiceDown(t *testing.T) {
	kv := newKV()
	Enqueue(kv, "u", play("a", 6000, "scrobble"), nil)
	b := &batches{err: errors.New("connection refused")}
	res, err := Flush(kv, b.send, 0, nil)
	if err == nil || res.Sent != 0 {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if len(kv.m) != 1 {
		t.Errorf("entry lost on failed flush")
	}
	// recovers on the next run
	b.err = nil
	if res, err := Flush(kv, b.send, 0, nil); err != nil || res.Sent != 1 || len(kv.m) != 0 {
		t.Errorf("retry: res=%+v err=%v left=%d", res, err, len(kv.m))
	}
}

// Entries are removed only after the batch holding them was acknowledged: a failure in the second batch keeps it.
func TestFlushPartialFailureKeepsUnsentBatch(t *testing.T) {
	kv := newKV()
	for i := 0; i < BatchSize+5; i++ {
		Enqueue(kv, "u", play(fmt.Sprintf("t%d", i), int64(60*(i+1)), "scrobble"), nil)
	}
	calls := 0
	send := func(p []string) (push.BatchResult, error) {
		calls++
		if calls == 2 {
			return push.BatchResult{}, errors.New("boom")
		}
		return push.BatchResult{Accepted: len(p)}, nil
	}
	res, err := Flush(kv, send, 0, nil)
	if err == nil || res.Sent != BatchSize {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if len(kv.m) != 5 {
		t.Errorf("left = %d, want 5", len(kv.m))
	}
}

func TestFlushBudgetStopsWithMore(t *testing.T) {
	kv := newKV()
	for i := 0; i < BatchSize*3; i++ {
		Enqueue(kv, "u", play(fmt.Sprintf("t%d", i), int64(60*(i+1)), "scrobble"), nil)
	}
	clock := time.Unix(0, 0)
	now := func() time.Time { return clock }
	send := func(p []string) (push.BatchResult, error) {
		clock = clock.Add(8 * time.Second)
		return push.BatchResult{}, nil
	}
	res, err := Flush(kv, send, 10*time.Second, now)
	if err != nil || !res.More {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if res.Sent != 2*BatchSize || len(kv.m) != BatchSize {
		t.Errorf("sent %d, left %d", res.Sent, len(kv.m))
	}
}

// Rows written by plugin versions before 0.2.0 are replayed (thumbnail stripped) and deleted.
func TestFlushDrainsLegacyPlayRows(t *testing.T) {
	kv := newKV()
	legacy := play("old", 120, "backfill")
	legacy.ArtworkThumb = strings.Repeat("Z", 15000)
	v, _ := json.Marshal(legacy)
	kv.m[scrobble.PlayKey("Kri:cky", 120, "old")] = v
	kv.m["play:broken:1:x"] = []byte("{not json")
	Enqueue(kv, "Kri:cky", play("new", 9000, "scrobble"), nil)
	b := &batches{}
	res, err := Flush(kv, b.send, 0, nil)
	if err != nil || res.Sent != 2 || res.Legacy != 1 || res.Dropped != 1 {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	all := strings.Join(b.calls[0], "\n")
	if strings.Contains(all, "ZZZZ") || !strings.Contains(all, `"username":"Kri:cky"`) || !strings.Contains(all, `"trackId":"old"`) {
		t.Errorf("payloads = %s", all)
	}
	if len(kv.m) != 0 {
		t.Errorf("left: %v", kv.m)
	}
}

func TestPending(t *testing.T) {
	kv := newKV()
	if Pending(kv) != 0 {
		t.Fatal("empty store pending")
	}
	Enqueue(kv, "u", play("a", 100, "scrobble"), nil)
	kv.m["play:u:1:x"] = []byte("{}")
	kv.m["other:key"] = []byte("1")
	if Pending(kv) != 2 {
		t.Errorf("pending = %d, want 2", Pending(kv))
	}
}
