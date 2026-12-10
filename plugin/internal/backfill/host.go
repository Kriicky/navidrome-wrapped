// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// HostService adapters: wire the pure-Go Backfiller to the real PDK host
// services (scrobbleRetriever, KVStore, SubsonicAPICall metadata resolution).
//
// These files carry //go:build wasip1 so they compile only in the wasm build;
// tests on host Go use the Retriever/Store/Resolver interfaces directly with
// fakes.
package backfill

import (
	"encoding/json"
	"fmt"
	"net/url"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"

	"navidrome-wrapped/plugin/internal/scrobble"
)

// ---------------------------------------------------------------------------
// HostRetriever — wraps ndhost.ScrobbleRetriever* fns.
// ---------------------------------------------------------------------------

type HostRetriever struct{}

func (r HostRetriever) GetScrobbles(username string, opts ScrobbleOptions) ([]ScrobbleRef, *ScrobbleOptions, error) {
	hOpts := ndhost.ScrobbleOptions{
		FromTimestamp: opts.FromTimestamp,
		ToTimestamp:   opts.ToTimestamp,
		Descending:    opts.Descending,
		MaxItems:      opts.MaxItems,
		Offset:        opts.Offset,
	}
	refs, next, err := ndhost.ScrobbleRetrieverGetScrobbles(username, hOpts)
	if err != nil {
		return nil, nil, err
	}
	out := make([]ScrobbleRef, len(refs))
	for i, ref := range refs {
		out[i] = ScrobbleRef{ID: ref.ID, MediaFileID: ref.MediaFileID, SubmissionTime: ref.SubmissionTime}
	}
	var outNext *ScrobbleOptions
	if next != nil {
		outNext = &ScrobbleOptions{
			FromTimestamp: next.FromTimestamp,
			ToTimestamp:   next.ToTimestamp,
			Descending:    next.Descending,
			MaxItems:      next.MaxItems,
			Offset:        next.Offset,
		}
	}
	return out, outNext, nil
}

func (r HostRetriever) GetFirstTimestamp(username string) (*int64, error) {
	return ndhost.ScrobbleRetrieverGetFirstTimestamp(username)
}

func (r HostRetriever) GetLastTimestamp(username string) (*int64, error) {
	return ndhost.ScrobbleRetrieverGetLastTimestamp(username)
}

func (r HostRetriever) GetScrobbleCount(username string, opts ScrobbleCountOptions) (int64, error) {
	hOpts := ndhost.ScrobbleCountOptions{
		FromTimestamp: opts.FromTimestamp,
		ToTimestamp:   opts.ToTimestamp,
	}
	return ndhost.ScrobbleRetrieverGetScrobbleCount(username, hOpts)
}

// ---------------------------------------------------------------------------
// HostStore — wraps ndhost.KVStore*.
// ---------------------------------------------------------------------------

type HostStore struct{}

func (s HostStore) Set(key string, value []byte) error {
	return ndhost.KVStoreSet(key, value)
}

func (s HostStore) Get(key string) ([]byte, bool, error) {
	return ndhost.KVStoreGet(key)
}

func (s HostStore) List(prefix string) ([]string, error) {
	return ndhost.KVStoreList(prefix)
}

// ---------------------------------------------------------------------------
// SubsonicResolver — resolves mediaFileID → PlayRecord via SubsonicAPICall.
// ---------------------------------------------------------------------------

type SubsonicResolver struct {
	// Username is the user whose annotations/library to query.
	Username string
}

// subsonicSong is the JSON shape of one <song> from getAlbumList2/search3.
type subsonicSong struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Album       string `json:"album"`
	Artist      string `json:"artist"`
	Duration    int    `json:"duration"` // seconds (Subsonic spec)
	Track       int    `json:"track"`
	AlbumArtist string `json:"albumArtist"`
}

// Resolve fetches the song metadata for mediaFileID via the Subsonic API
// (internal call, no network round-trip — plugins/host_subsonicapi.go).
//
// Strategy: getAlbumList2 with type=frequent gives the user's most-played
// tracks; we search there first (by ID). If not found, we try a search3
// by ID (the API may support ID lookup in some versions; if not, we return
// an error and the backfiller skips the track).
func (r SubsonicResolver) Resolve(mediaFileID string, playedAt int64) (scrobble.PlayRecord, error) {
	// Try getSong by ID first (simplest; some Navidrome versions support it).
	uri := fmt.Sprintf("getSong?id=%s&u=%s", url.QueryEscape(mediaFileID), url.QueryEscape(r.Username))
	respJSON, err := ndhost.SubsonicAPICall(uri)
	if err == nil && respJSON != "" {
		song, ok := parseSubsonicSong(respJSON)
		if ok {
			return recFromSong(song, mediaFileID, playedAt), nil
		}
	}
	// Fallback: search3 by id.
	uri = fmt.Sprintf("search3?query=%s&count=1&u=%s", url.QueryEscape(mediaFileID), url.QueryEscape(r.Username))
	respJSON, err = ndhost.SubsonicAPICall(uri)
	if err != nil {
		return scrobble.PlayRecord{}, err
	}
	song, ok := parseSubsonicSong(respJSON)
	if !ok {
		return scrobble.PlayRecord{}, fmt.Errorf("resolve %s: not found", mediaFileID)
	}
	return recFromSong(song, mediaFileID, playedAt), nil
}

// parseSubsonicSong extracts the first <song> from a Subsonic JSON response.
// The response shape is {"subsonic-response":{"status":"ok","song":{…}}}
// or {"subsonic-response":{"searchResult3":{"song":[{…}]}}}.
func parseSubsonicSong(respJSON string) (subsonicSong, bool) {
	var envelope struct {
		SubsonicResponse struct {
			Status       string          `json:"status"`
			Song         json.RawMessage `json:"song"`
			SearchResult json.RawMessage `json:"searchResult3"`
		} `json:"subsonic-response"`
	}
	if err := json.Unmarshal([]byte(respJSON), &envelope); err != nil {
		return subsonicSong{}, false
	}
	_sr := envelope.SubsonicResponse
	if len(_sr.Song) > 0 {
		var s subsonicSong
		if err := json.Unmarshal(_sr.Song, &s); err == nil {
			return s, true
		}
	}
	if len(_sr.SearchResult) > 0 {
		var sr struct {
			Song []subsonicSong `json:"song"`
		}
		if err := json.Unmarshal(_sr.SearchResult, &sr); err == nil && len(sr.Song) > 0 {
			return sr.Song[0], true
		}
	}
	return subsonicSong{}, false
}

func recFromSong(s subsonicSong, mediaFileID string, playedAt int64) scrobble.PlayRecord {
	return scrobble.PlayRecord{
		TrackID:     s.ID,
		Title:       s.Title,
		Album:       s.Album,
		Artist:      s.Artist,
		DurationSec: float32(s.Duration),
		PlayedMs:    nil, // backfill doesn't know position
		Counted:     true,
		PlayedAt:    playedAt,
		Source:      "backfill",
	}
}
