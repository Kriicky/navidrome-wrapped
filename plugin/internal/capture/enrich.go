// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package capture

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"navidrome-wrapped/plugin/internal/scrobble"
)

const (
	// thumbSize is the requested cover size in px; Navidrome downscales
	// server-side (getCoverArt&size=), so the plugin never decodes images.
	// 160px stays sharp at the dashboard's 44-96 CSS px on 2x screens (64px looked soft).
	thumbSize = 160
	// maxThumbBytes drops oversized responses (e.g. server ignored size=). At 160px JPEG
	// covers are ~10 KB and PNG covers ~40 KB; the companion service accepts up to 96 KiB.
	maxThumbBytes = 96 * 1024
	// albumCacheTTL bounds the Cache entries holding per-album metadata/art.
	albumCacheTTL = 7 * 24 * 3600
)

// trackMeta is what getSong yields for a track.
type trackMeta struct {
	Genre     string
	AlbumID   string
	AlbumYear int
}

// albumMeta is the cached per-album enrichment (JSON in the plugin Cache).
// Empty fields mean "unresolved"; failures are cached too (short-circuit).
type albumMeta struct {
	TrackCount int    `json:"n,omitempty"`
	Year       int    `json:"y,omitempty"`
	Thumb      string `json:"t,omitempty"`
}

const maxTrackCacheEntries = 500

var trackCache = map[string]trackMeta{}

// lookupTrack fetches genre/albumId/year for a track via getSong (cached in
// memory for the plugin instance). Zero value on any failure.
func lookupTrack(username, trackID string) trackMeta {
	if m, ok := trackCache[trackID]; ok {
		return m
	}
	var m trackMeta
	uri := fmt.Sprintf("getSong?id=%s&u=%s", url.QueryEscape(trackID), url.QueryEscape(username))
	if respJSON, err := subsonicCall(uri); err == nil && respJSON != "" {
		var env struct {
			R struct {
				Song struct {
					Genre   string `json:"genre"`
					AlbumID string `json:"albumId"`
					Year    int    `json:"year"`
				} `json:"song"`
			} `json:"subsonic-response"`
		}
		if json.Unmarshal([]byte(respJSON), &env) == nil {
			s := env.R.Song
			m = trackMeta{Genre: s.Genre, AlbumID: s.AlbumID, AlbumYear: s.Year}
		}
	}
	if len(trackCache) >= maxTrackCacheEntries {
		trackCache = map[string]trackMeta{}
	}
	trackCache[trackID] = m
	return m
}

// lookupGenre returns the track's genre ("" if unknown).
func lookupGenre(username, trackID string) string { return lookupTrack(username, trackID).Genre }

// enrichAlbum fills AlbumTrackCount, AlbumYear (if getSong lacked it) and
// ArtworkThumb from getAlbum/getCoverArt, cached per album in the plugin
// Cache so each album is resolved once per TTL. Best-effort: never fails.
func (c *Captor) enrichAlbum(rec *scrobble.PlayRecord) {
	if rec.AlbumID == "" {
		return
	}
	m := albumInfo(c.User, rec.AlbumID)
	rec.AlbumTrackCount = m.TrackCount
	if rec.AlbumYear == 0 {
		rec.AlbumYear = m.Year
	}
	rec.ArtworkThumb = m.Thumb
}

func albumInfo(username, albumID string) albumMeta {
	key := "albummeta2:" + albumID // v2: 160px thumbs (v1 entries held 64px ones)
	if v, ok, err := cacheGet(key); err == nil && ok {
		var m albumMeta
		if json.Unmarshal([]byte(v), &m) == nil {
			return m
		}
	}
	var m albumMeta
	uri := fmt.Sprintf("getAlbum?id=%s&u=%s", url.QueryEscape(albumID), url.QueryEscape(username))
	if respJSON, err := subsonicCall(uri); err == nil && respJSON != "" {
		var env struct {
			R struct {
				Album struct {
					SongCount int `json:"songCount"`
					Year      int `json:"year"`
				} `json:"album"`
			} `json:"subsonic-response"`
		}
		if json.Unmarshal([]byte(respJSON), &env) == nil {
			m.TrackCount, m.Year = env.R.Album.SongCount, env.R.Album.Year
		}
	}
	m.Thumb = fetchThumb(username, albumID)
	if b, err := json.Marshal(m); err == nil {
		if err := cacheSet(key, string(b), albumCacheTTL); err != nil {
			logWarn("cache album meta: " + err.Error())
		}
	}
	return m
}

// fetchThumb returns the base64 cover thumbnail ("" on failure / non-image /
// too large). Uses SubsonicAPICallRaw so no http permission is needed.
func fetchThumb(username, albumID string) string {
	uri := "getCoverArt?id=" + url.QueryEscape(albumID) + "&size=" + strconv.Itoa(thumbSize) +
		"&u=" + url.QueryEscape(username)
	ct, data, err := subsonicRaw(uri)
	if err != nil || len(data) == 0 || len(data) > maxThumbBytes {
		return ""
	}
	if !strings.HasPrefix(ct, "image/") || !isJPEGOrPNG(data) {
		return ""
	}
	return base64.StdEncoding.EncodeToString(data)
}

// isJPEGOrPNG checks the magic bytes (the companion service accepts only these;
// the Content-Type header alone is attacker/server-controlled and says nothing
// about the bytes, e.g. image/svg+xml would pass an "image/" prefix test).
func isJPEGOrPNG(b []byte) bool {
	if len(b) >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF {
		return true
	}
	return len(b) > 8 && string(b[:8]) == "\x89PNG\r\n\x1a\n"
}
