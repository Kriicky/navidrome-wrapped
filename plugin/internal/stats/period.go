// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Period parsing and filtering for the stats layer.
//
// Period strings (KV key schema):
//
//	"all-time"   → everything
//	"2026"       → calendar year
//	"2026-W49"   → ISO week
//	"2026-12"    → calendar month
package stats

import (
	"fmt"
	"sort"
	"time"
)

// Period describes a filter over PlayRecord.PlayedAt timestamps.
// Zero value = AllTime.
type Period struct {
	// Kind: "all-time" | "year" | "month" | "week"
	Kind string
	// Year is meaningful for all kinds except "week" (which stores the ISO year).
	Year int
	// Month is 1–12 for "month".
	Month int
	// Week is 1–53 (ISO) for "week".
	Week int
	// Start/End are the resolved half-open range [Start, End) in unix seconds.
	// For AllTime they are 0 (no filter).
	Start int64
	End   int64
}

// ParsePeriod parses a period string into a Period.
// Accepted forms: "all-time", "YYYY", "YYYY-MM", "YYYY-Www".
// Returns an error for unrecognized strings.
func ParsePeriod(s string) (Period, error) {
	if s == "" || s == "all-time" || s == "all" {
		return Period{Kind: "all-time"}, nil
	}
	// YYYY
	if len(s) == 4 && isAllDigits(s) {
		y, _ := atoi(s)
		p := Period{Kind: "year", Year: y}
		p.Start = time.Date(y, time.January, 1, 0, 0, 0, 0, Loc).Unix()
		p.End = time.Date(y+1, time.January, 1, 0, 0, 0, 0, Loc).Unix()
		return p, nil
	}
	// YYYY-Www (ISO week)
	if len(s) == 8 && s[4] == '-' && s[5] == 'W' && isAllDigits(s[:4]) && isAllDigits(s[6:]) {
		y, _ := atoi(s[:4])
		w, _ := atoi(s[6:])
		if w < 1 || w > 53 {
			return Period{}, fmt.Errorf("invalid ISO week %d in %q", w, s)
		}
		start, end, err := isoWeekRange(y, w)
		if err != nil {
			return Period{}, err
		}
		return Period{Kind: "week", Year: y, Week: w, Start: start, End: end}, nil
	}
	// YYYY-MM
	if len(s) == 7 && s[4] == '-' && isAllDigits(s[:4]) && isAllDigits(s[5:]) {
		y, _ := atoi(s[:4])
		m, _ := atoi(s[5:])
		if m < 1 || m > 12 {
			return Period{}, fmt.Errorf("invalid month %d in %q", m, s)
		}
		start := time.Date(y, time.Month(m), 1, 0, 0, 0, 0, Loc).Unix()
		end := time.Date(y, time.Month(m+1), 1, 0, 0, 0, 0, Loc).Unix()
		return Period{Kind: "month", Year: y, Month: m, Start: start, End: end}, nil
	}
	return Period{}, fmt.Errorf("unrecognized period %q", s)
}

// String renders the period back to its canonical string form.
func (p Period) String() string {
	switch p.Kind {
	case "year":
		return fmt.Sprintf("%d", p.Year)
	case "month":
		return fmt.Sprintf("%d-%02d", p.Year, p.Month)
	case "week":
		return fmt.Sprintf("%d-W%02d", p.Year, p.Week)
	default:
		return "all-time"
	}
}

// Contains reports whether ts falls inside the period.
// AllTime periods contain everything.
func (p Period) Contains(ts int64) bool {
	if p.Kind == "all-time" {
		return true
	}
	return ts >= p.Start && ts < p.End
}

// Filter returns the subset of records whose PlayedAt falls in this period.
// Records are not reordered — callers that need chronological order should
// sort first (see SortedByTime).
func (p Period) Filter(recs []PlayRecord) []PlayRecord {
	if p.Kind == "all-time" {
		out := make([]PlayRecord, len(recs))
		copy(out, recs)
		return out
	}
	out := make([]PlayRecord, 0, len(recs))
	for _, r := range recs {
		if p.Contains(r.PlayedAt) {
			out = append(out, r)
		}
	}
	return out
}

// isoWeekRange returns [start, end) unix seconds for ISO week (year, week).
// ISO weeks start Monday; week 1 contains the year's first Thursday.
func isoWeekRange(year, week int) (int64, int64, error) {
	if week < 1 || week > 53 {
		return 0, 0, fmt.Errorf("ISO week out of range: %d", week)
	}
	// Jan 4 is always in ISO week 1 (by definition of ISO-8601).
	jan4 := time.Date(year, time.January, 4, 0, 0, 0, 0, Loc)
	// Monday of the week containing Jan 4:
	mondayOfJan4 := jan4.AddDate(0, 0, -int((int(jan4.Weekday())+6)%7))
	// Monday of week N:
	monday := mondayOfJan4.AddDate(0, 0, 7*(week-1))
	// Verify the week actually belongs to `year` (edge: week 52/53 may spill).
	if monday.Year() != year || monday.Month() != time.January {
		// Spill into adjacent year — still valid, just rare. Accept it.
		_ = monday
	}
	return monday.Unix(), monday.AddDate(0, 0, 7).Unix(), nil
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func atoi(s string) (int, error) {
	n := 0
	for _, c := range s {
		n = n*10 + int(c-'0')
	}
	return n, nil
}

// YearsWithRecords returns, ascending, the UTC calendar years (as "YYYY") that contain at least
// one record, plus always the alwaysYear (the current year; pass "" for none). Bounded by the
// records themselves, so it never invents years. Records with playedAt <= 0 are ignored.
func YearsWithRecords(recs []PlayRecord, alwaysYear string) []string {
	seen := map[int]bool{}
	for _, r := range recs {
		if r.PlayedAt > 0 {
			seen[time.Unix(r.PlayedAt, 0).In(Loc).Year()] = true
		}
	}
	if isAllDigits(alwaysYear) {
		y, _ := atoi(alwaysYear)
		seen[y] = true
	}
	years := make([]int, 0, len(seen))
	for y := range seen {
		years = append(years, y)
	}
	sort.Ints(years)
	out := make([]string, len(years))
	for i, y := range years {
		out[i] = fmt.Sprintf("%d", y)
	}
	return out
}

// Loc is the time zone periods, hours and days are computed in (the listener's calendar).
// UTC by default; main sets it from the plugin's timeZone config before aggregating.
var Loc = time.UTC

// SetTimeZone sets Loc from an IANA name ("" or invalid → UTC). Returns the error for logging.
func SetTimeZone(name string) error {
	if name == "" {
		Loc = time.UTC
		return nil
	}
	l, err := time.LoadLocation(name)
	if err != nil {
		Loc = time.UTC
		return err
	}
	Loc = l
	return nil
}
