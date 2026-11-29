package web

import (
	"testing"
	"time"

	"github.com/rwlove/PUMP/internal/models"
)

// The inline window is the 7-day default plus a day of slack, counted back
// from the server's local date. stats.js mirrors this as STATS_INLINE_DAYS.
func TestStatsInlineCutoff(t *testing.T) {
	cases := []struct{ now, want string }{
		{"2026-11-28", "2026-11-20"},
		{"2026-03-05", "2026-02-25"}, // across a month boundary
		{"2026-01-03", "2025-12-26"}, // across a year boundary
	}
	for _, c := range cases {
		now, _ := time.ParseInLocation("2006-01-02", c.now, time.Local)
		if got := statsInlineCutoff(now.Add(15 * time.Hour)); got != c.want {
			t.Errorf("statsInlineCutoff(%s) = %s, want %s", c.now, got, c.want)
		}
	}
}

// Pending (unconfirmed CV) sets never reach the stats data; confirmed sets
// keep their order.
func TestConfirmedSets(t *testing.T) {
	in := []models.Set{
		{ID: 1, Name: "a"},
		{ID: 2, Name: "b", Pending: true},
		{ID: 3, Name: "c"},
	}
	got := confirmedSets(in)
	if len(got) != 2 || got[0].ID != 1 || got[1].ID != 3 {
		t.Fatalf("confirmedSets = %+v, want IDs 1 and 3", got)
	}
	if out := confirmedSets(nil); out == nil || len(out) != 0 {
		t.Fatalf("confirmedSets(nil) = %#v, want empty non-nil slice", out)
	}
}
