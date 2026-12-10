// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package capture

import (
	"encoding/json"
	"errors"
	"net/url"
)

// ErrNoSong means getSong could not be called or answered unparseably (transient):
// the caller should skip the item for now rather than record "no art". A track
// Navidrome reports as not found (status "failed", e.g. deleted from the library)
// is a miss instead, so it cannot block the queue run after run.
var ErrNoSong = errors.New("getSong failed")

// songRefs are the artwork-relevant ids getSong yields for a track.
type songRefs struct {
	AlbumID  string `json:"albumId"`
	ArtistID string `json:"artistId"`
	CoverArt string `json:"coverArt"`
}

// ArtResolver resolves cover thumbnails for the artwork backfill, caching
// fetched covers by cover id for the lifetime of one run.
type ArtResolver struct {
	User   string
	covers map[string]string
}

// Resolve returns the base64 thumbnail for kind ("track" | "album" | "artist") using
// sampleTrackID to find the cover: album art for tracks and albums, the artist image
// ("ar-<id>") for artists. thumb == "" with err == nil means Navidrome has no usable art.
func (r *ArtResolver) Resolve(kind, sampleTrackID string) (thumb string, err error) {
	if r.covers == nil {
		r.covers = map[string]string{}
	}
	respJSON, err := subsonicCall("getSong?id=" + url.QueryEscape(sampleTrackID) + "&u=" + url.QueryEscape(r.User))
	if err != nil || respJSON == "" {
		return "", ErrNoSong
	}
	var env struct {
		R struct {
			Status string   `json:"status"`
			Song   songRefs `json:"song"`
		} `json:"subsonic-response"`
	}
	if json.Unmarshal([]byte(respJSON), &env) != nil {
		return "", ErrNoSong
	}
	if env.R.Status == "failed" {
		return "", nil // not in the library any more: no art to find
	}
	s := env.R.Song
	var ids []string
	if kind == "artist" {
		if s.ArtistID != "" {
			ids = []string{"ar-" + s.ArtistID}
		}
	} else {
		ids = []string{s.AlbumID, s.CoverArt}
	}
	for _, id := range ids {
		if id == "" {
			continue
		}
		t, ok := r.covers[id]
		if !ok {
			t = fetchThumb(r.User, id)
			r.covers[id] = t
		}
		if t != "" {
			return t, nil
		}
	}
	return "", nil
}
