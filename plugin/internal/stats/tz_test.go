// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package stats

import (
	"testing"
	"time"
)

func TestTimeZoneShiftsHoursAndPeriods(t *testing.T) {
	t.Cleanup(func() { Loc = time.UTC })
	if err := SetTimeZone("America/New_York"); err != nil {
		t.Fatal(err)
	}
	// 2027-01-01 02:00 UTC is still 2026-12-31 21:00 in New York.
	ts := time.Date(2027, 1, 1, 2, 0, 0, 0, time.UTC).Unix()
	if got := time.Unix(ts, 0).In(Loc).Hour(); got != 21 {
		t.Errorf("hour = %d, want 21", got)
	}
	p, err := ParsePeriod("2026")
	if err != nil {
		t.Fatal(err)
	}
	if !(ts >= p.Start && ts < p.End) {
		t.Errorf("a New Year's Eve 21:00 New York play must fall in 2026: %d not in [%d,%d)", ts, p.Start, p.End)
	}
	if err := SetTimeZone("Not/AZone"); err == nil || Loc != time.UTC {
		t.Errorf("invalid zone must error and fall back to UTC")
	}
}
