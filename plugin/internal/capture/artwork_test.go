// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package capture

import (
	"errors"
	"strings"
	"testing"
)

var jpeg = []byte{0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3}

func TestArtResolverAlbumArtistAndMisses(t *testing.T) {
	setup(t)
	subsonicCall = func(u string) (string, error) {
		switch {
		case strings.Contains(u, "id=t1&"):
			return `{"subsonic-response":{"status":"ok","song":{"albumId":"al1","artistId":"ar9","coverArt":"mf-t1"}}}`, nil
		case strings.Contains(u, "id=t2&"):
			return `{"subsonic-response":{"status":"ok","song":{"albumId":"al2","artistId":""}}}`, nil
		default:
			return `{"subsonic-response":{"status":"failed"}}`, nil
		}
	}
	var fetched []string
	subsonicRaw = func(u string) (string, []byte, error) {
		fetched = append(fetched, u)
		if strings.Contains(u, "id=al1&") || strings.Contains(u, "id=ar-ar9&") {
			return "image/jpeg", jpeg, nil
		}
		return "image/webp", []byte("RIFFxxxxWEBP"), nil // Navidrome's placeholder is not JPEG/PNG → no art
	}
	r := &ArtResolver{User: "u"}
	if th, err := r.Resolve("album", "t1"); err != nil || th == "" {
		t.Fatalf("album: %q %v", th, err)
	}
	if th, err := r.Resolve("track", "t1"); err != nil || th == "" {
		t.Fatalf("track: %q %v", th, err)
	}
	if n := len(fetched); n != 1 {
		t.Errorf("album cover fetched %d times, want 1 (cached per run)", n)
	}
	if th, err := r.Resolve("artist", "t1"); err != nil || th == "" {
		t.Fatalf("artist: %q %v", th, err)
	}
	if th, err := r.Resolve("artist", "t2"); err != nil || th != "" {
		t.Errorf("artist without id: want miss, got %q %v", th, err)
	}
	if th, err := r.Resolve("album", "t2"); err != nil || th != "" {
		t.Errorf("non-JPEG/PNG cover: want miss, got %q %v", th, err)
	}
	if th, err := r.Resolve("track", "gone"); err != nil || th != "" {
		t.Errorf("track not in library: want a miss, got %q %v", th, err)
	}
	subsonicCall = func(string) (string, error) { return "", errors.New("down") }
	if _, err := r.Resolve("track", "t9"); !errors.Is(err, ErrNoSong) {
		t.Errorf("transport error: want ErrNoSong, got %v", err)
	}
}
