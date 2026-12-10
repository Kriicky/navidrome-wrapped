// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package main

import "testing"

func TestFollowUpIDNeverReusesTheRunningID(t *testing.T) {
	t.Cleanup(func() { currentScheduleID = "" })
	for _, c := range []struct{ running, want string }{
		{"wrapped-art-u", "wrapped-art-u-a"},   // first run (bootstrap/rebuild id)
		{"wrapped-art-u-a", "wrapped-art-u-b"}, // follow-ups alternate
		{"wrapped-art-u-b", "wrapped-art-u-a"},
		{"wrapped-user-u", "wrapped-art-u-a"},
	} {
		currentScheduleID = c.running
		if got := followUpID("wrapped-art-u"); got != c.want || got == c.running {
			t.Errorf("running %s: got %s, want %s", c.running, got, c.want)
		}
	}
}
