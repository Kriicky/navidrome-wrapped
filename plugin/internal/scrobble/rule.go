// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Package scrobble implements Navidrome's 50%/4min threshold rule and
// shared play-record types for the navidrome-wrapped plugin.
package scrobble

// Counted reports whether a play at positionMs passes Navidrome's threshold:
// played ≥50% of the track OR 4 minutes (240 000 ms), whichever comes first.
//
// Edge cases (matching Navidrome core/scrobbler/play_tracker.go:377):
//   - durationSec ≤ 0 (unknown/CD grab): threshold is 240 000 ms (4-min rule only).
//   - Short tracks (<8s, e.g. intros): 50% rule wins; a 6s track counts at 3s.
//   - positionMs 0 with any positive duration: counts iff threshold is 0 (never; 50% of 0 is 0).
func Counted(positionMs int64, durationSec float32) bool {
	durationMs := int64(durationSec * 1000)
	threshold := durationMs / 2
	if durationMs <= 0 {
		// Unknown or zero-length: fall back to the 4-min rule only.
		threshold = 240_000
	}
	if threshold > 240_000 {
		threshold = 240_000
	}
	return positionMs >= threshold
}
