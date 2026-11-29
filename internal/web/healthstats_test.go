package web

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/shopspring/decimal"

	"github.com/rwlove/PUMP/internal/models"
)

// rec is a small helper to build a HealthRecord with a decimal Value.
func rec(metric string, start time.Time, value float64, extra string) models.HealthRecord {
	d := decimal.NewFromFloat(value)
	end := start
	r := models.HealthRecord{
		MetricType: metric,
		StartTime:  start,
		EndTime:    &end,
		Value:      &d,
	}
	if extra != "" {
		r.Extra = json.RawMessage(extra)
	}
	return r
}

// TestAggregateHealthSleepStagesNumeric verifies that Health Connect's numeric
// stage codes (4=LIGHT, 5=DEEP, 6=REM) are decoded — the bug that left Deep
// sleep perpetually at zero. Mirrors the real on-device payload shape.
func TestAggregateHealthSleepStagesNumeric(t *testing.T) {
	day := time.Date(2026, 6, 9, 23, 0, 0, 0, time.Local)
	extra := `{"stages":[
		{"stage":"5","duration_seconds":3600},
		{"stage":"4","duration_seconds":1200},
		{"stage":"6","duration_seconds":600},
		{"stage":"1","duration_seconds":300}
	],"duration_seconds":5700}`

	out := aggregateHealth([]models.HealthRecord{rec("sleep", day, 5700, extra)})
	if len(out.Sleep) != 1 {
		t.Fatalf("want 1 sleep night, got %d", len(out.Sleep))
	}
	n := out.Sleep[0]
	if n.Deep != 60 {
		t.Errorf("Deep: want 60 min (stage 5), got %v", n.Deep)
	}
	if n.Light != 20 {
		t.Errorf("Light: want 20 min (stage 4), got %v", n.Light)
	}
	if n.REM != 10 {
		t.Errorf("REM: want 10 min (stage 6), got %v", n.REM)
	}
	if n.Awake != 5 {
		t.Errorf("Awake: want 5 min (stage 1), got %v", n.Awake)
	}
}

// TestAggregateHealthSleepBedWakeTimes verifies bed time (earliest start) and
// wake time (latest end) are carried through as 12-hour formatted strings.
func TestAggregateHealthSleepBedWakeTimes(t *testing.T) {
	start := time.Date(2026, 6, 8, 22, 45, 0, 0, time.Local)
	end := time.Date(2026, 6, 9, 6, 32, 0, 0, time.Local)
	d := decimal.NewFromFloat(28020) // 7h47m in seconds
	rc := models.HealthRecord{
		MetricType: "sleep",
		StartTime:  start,
		EndTime:    &end,
		Value:      &d,
	}

	out := aggregateHealth([]models.HealthRecord{rc})
	if len(out.Sleep) != 1 {
		t.Fatalf("want 1 sleep night, got %d", len(out.Sleep))
	}
	n := out.Sleep[0]
	if want := start.Format("3:04 PM"); n.Bedtime != want {
		t.Errorf("Bedtime: want %q, got %q", want, n.Bedtime)
	}
	if want := end.Format("3:04 PM"); n.WakeTime != want {
		t.Errorf("WakeTime: want %q, got %q", want, n.WakeTime)
	}
}

// TestAggregateHealthSleepSnapshotsDedupe mirrors the real bridge payload: a
// single night re-reported as several cumulative snapshots with a growing
// top-level start_time and growing duration/stages. The night's duration must
// reflect the final snapshot (not the sum of all of them), and bed/wake come
// from the stage timestamps, not the equal top-level start==end.
func TestAggregateHealthSleepSnapshotsDedupe(t *testing.T) {
	// Real bed 10:45 PM → wake 6:15 AM (7h30m). Stages carry the truth; the
	// top-level start==end is a useless fallback that grows per snapshot.
	stagesPartial := `{"stages":[
		{"stage":"4","start_time":"2026-06-08T22:45:00Z","end_time":"2026-06-09T00:45:00Z","duration_seconds":7200},
		{"stage":"5","start_time":"2026-06-09T00:45:00Z","end_time":"2026-06-09T02:45:00Z","duration_seconds":7200}
	]}`
	stagesFull := `{"stages":[
		{"stage":"4","start_time":"2026-06-08T22:45:00Z","end_time":"2026-06-09T00:45:00Z","duration_seconds":7200},
		{"stage":"5","start_time":"2026-06-09T00:45:00Z","end_time":"2026-06-09T02:45:00Z","duration_seconds":7200},
		{"stage":"6","start_time":"2026-06-09T02:45:00Z","end_time":"2026-06-09T06:15:00Z","duration_seconds":12600}
	]}`

	mk := func(startUTC string, durSecs float64, extra string) models.HealthRecord {
		st, _ := time.Parse(time.RFC3339, startUTC)
		d := decimal.NewFromFloat(durSecs)
		end := st // bridge fallback: end == start
		return models.HealthRecord{MetricType: "sleep", StartTime: st, EndTime: &end, Value: &d, Extra: json.RawMessage(extra)}
	}

	recs := []models.HealthRecord{
		mk("2026-06-09T04:00:00Z", 14400, stagesPartial), // early snapshot, 4h so far
		mk("2026-06-09T07:00:00Z", 27000, stagesFull),    // final snapshot, 7h30m
	}
	out := aggregateHealth(recs)
	if len(out.Sleep) != 1 {
		t.Fatalf("want 1 sleep night (snapshots collapsed), got %d", len(out.Sleep))
	}
	n := out.Sleep[0]
	// Final snapshot is 7h30m = 450 min — NOT 14400+27000 summed (690 min).
	if n.Minutes != 450 {
		t.Errorf("Minutes: want 450 (final snapshot only), got %v", n.Minutes)
	}
	bed := time.Date(2026, 6, 8, 22, 45, 0, 0, time.UTC).Local().Format("3:04 PM")
	wake := time.Date(2026, 6, 9, 6, 15, 0, 0, time.UTC).Local().Format("3:04 PM")
	if n.Bedtime != bed {
		t.Errorf("Bedtime: want %q (earliest stage start), got %q", bed, n.Bedtime)
	}
	if n.WakeTime != wake {
		t.Errorf("WakeTime: want %q (latest stage end), got %q", wake, n.WakeTime)
	}
}

// TestAggregateHealthRestingHRProxy verifies that when only raw heart_rate is
// present (no resting_heart_rate), a resting proxy is synthesized from the
// day's minimum so the Resting HR tile/line populate.
func TestAggregateHealthRestingHRProxy(t *testing.T) {
	d := time.Date(2026, 6, 7, 1, 0, 0, 0, time.Local)
	recs := []models.HealthRecord{
		rec("heart_rate", d, 85, ""),
		rec("heart_rate", d.Add(time.Minute), 70, ""),
		rec("heart_rate", d.Add(2*time.Minute), 100, ""),
	}
	// A full day of readings (the proxy needs one about every hour).
	for i := 3; i < minRestingProxySamples; i++ {
		recs = append(recs, rec("heart_rate", d.Add(time.Duration(i)*time.Hour/2), 80, ""))
	}
	out := aggregateHealth(recs)
	if len(out.RestingHR) != 1 {
		t.Fatalf("want 1 resting proxy day, got %d", len(out.RestingHR))
	}
	if out.RestingHR[0].Value != 70 {
		t.Errorf("resting proxy: want 70 (daily min), got %v", out.RestingHR[0].Value)
	}
	if len(out.DailyHR) != 1 || out.DailyHR[0].Max != 100 || out.DailyHR[0].Min != 70 {
		t.Errorf("DailyHR spread wrong: %+v", out.DailyHR)
	}
}

// TestAggregateHealthRestingHRRealWins verifies a real resting_heart_rate
// record takes precedence over the heart_rate-min proxy on the same day.
func TestAggregateHealthRestingHRRealWins(t *testing.T) {
	d := time.Date(2026, 6, 7, 10, 0, 0, 0, time.Local)
	out := aggregateHealth([]models.HealthRecord{
		rec("heart_rate", d, 70, ""),
		rec("resting_heart_rate", d, 55, ""),
	})
	if len(out.RestingHR) != 1 || out.RestingHR[0].Value != 55 {
		t.Errorf("real resting_heart_rate should win (55), got %+v", out.RestingHR)
	}
}

// TestAggregateHealthDistinctIntervalsSum verifies that genuine sub-day
// intervals (distinct start_times) sum, for both steps and active calories.
func TestAggregateHealthDistinctIntervalsSum(t *testing.T) {
	d := time.Date(2026, 6, 8, 0, 0, 0, 0, time.Local)
	out := aggregateHealth([]models.HealthRecord{
		rec("active_calories", d, 174, ""),
		rec("active_calories", d.Add(time.Hour), 89, ""),
		rec("steps", d, 1000, ""),
		rec("steps", d.Add(time.Hour), 500, ""),
	})
	if len(out.ActiveCalories) != 1 || out.ActiveCalories[0].Value != 263 {
		t.Errorf("active calories distinct intervals: want 263 (174+89), got %+v", out.ActiveCalories)
	}
	if len(out.DailySteps) != 1 || out.DailySteps[0].Value != 1500 {
		t.Errorf("steps distinct intervals: want 1500 (1000+500), got %+v", out.DailySteps)
	}
}

// TestAggregateHealthCumulativeSnapshots verifies that re-reported cumulative
// daily snapshots (same midnight start, growing running total) collapse to the
// day's MAX instead of summing — the bug that inflated steps ~9x.
func TestAggregateHealthCumulativeSnapshots(t *testing.T) {
	d := time.Date(2026, 6, 8, 0, 0, 0, 0, time.Local)
	out := aggregateHealth([]models.HealthRecord{
		rec("steps", d, 2660, ""),
		rec("steps", d, 3146, ""),
		rec("steps", d, 4607, ""),
		rec("active_calories", d, 100, ""),
		rec("active_calories", d, 263, ""),
		rec("active_calories", d, 263, ""),
	})
	if len(out.DailySteps) != 1 || out.DailySteps[0].Value != 4607 {
		t.Errorf("steps: want daily max 4607 (not summed), got %+v", out.DailySteps)
	}
	if len(out.ActiveCalories) != 1 || out.ActiveCalories[0].Value != 263 {
		t.Errorf("active calories: want daily max 263 (not summed), got %+v", out.ActiveCalories)
	}
}

// TestAggregateHealthSleepExcludesAwake: a night's Minutes is time asleep.
// The session span (bed→wake) includes awake stages, which must not count:
// Rob's Oct 31 night showed 11h51m "total sleep" with 1h18m of it awake.
func TestAggregateHealthSleepExcludesAwake(t *testing.T) {
	day := time.Date(2026, 6, 9, 7, 0, 0, 0, time.Local)
	extra := `{"stages":[
		{"stage":"5","duration_seconds":3600},
		{"stage":"4","duration_seconds":14400},
		{"stage":"6","duration_seconds":5400},
		{"stage":"1","duration_seconds":1800}
	]}`
	// Span 7h (25200 s) = 6h30m asleep + 30m awake.
	out := aggregateHealth([]models.HealthRecord{rec("sleep", day, 25200, extra)})
	if len(out.Sleep) != 1 {
		t.Fatalf("want 1 night, got %d", len(out.Sleep))
	}
	n := out.Sleep[0]
	if n.Minutes != 390 {
		t.Errorf("Minutes: want 390 (7h span minus 30m awake), got %v", n.Minutes)
	}
	if n.Awake != 30 {
		t.Errorf("Awake: want 30, got %v", n.Awake)
	}
}

// TestAggregateHealthSleepNapDoesNotMoveWake: a nap folded into the same day
// still adds to Minutes, but bed/wake times come from the main sleep, not the
// nap's afternoon end (which showed as "Wake 3:03 PM").
func TestAggregateHealthSleepNapDoesNotMoveWake(t *testing.T) {
	mk := func(start, end time.Time) models.HealthRecord {
		d := decimal.NewFromFloat(end.Sub(start).Seconds())
		e := end
		return models.HealthRecord{MetricType: "sleep", StartTime: start, EndTime: &e, Value: &d}
	}
	bed := time.Date(2026, 6, 8, 22, 0, 0, 0, time.Local)
	wake := time.Date(2026, 6, 9, 6, 0, 0, 0, time.Local)
	napStart := time.Date(2026, 6, 9, 14, 0, 0, 0, time.Local)
	napEnd := time.Date(2026, 6, 9, 15, 0, 0, 0, time.Local)
	out := aggregateHealth([]models.HealthRecord{mk(bed, wake), mk(napStart, napEnd)})
	if len(out.Sleep) != 1 {
		t.Fatalf("want 1 day, got %d", len(out.Sleep))
	}
	n := out.Sleep[0]
	if n.Minutes != 540 {
		t.Errorf("Minutes: want 540 (8h night + 1h nap), got %v", n.Minutes)
	}
	if want := bed.Format("3:04 PM"); n.Bedtime != want {
		t.Errorf("Bedtime: want %q, got %q", want, n.Bedtime)
	}
	if want := wake.Format("3:04 PM"); n.WakeTime != want {
		t.Errorf("WakeTime: want %q (main sleep), got %q (nap end?)", want, n.WakeTime)
	}
}

// TestAggregateHealthRestingHRProxyNeedsADay: one daytime reading is not a
// resting heart rate, so no proxy is made from it (it still shows as that
// day's heart-rate range).
func TestAggregateHealthRestingHRProxyNeedsADay(t *testing.T) {
	d := time.Date(2026, 11, 2, 12, 54, 0, 0, time.Local)
	out := aggregateHealth([]models.HealthRecord{rec("heart_rate", d, 103, "")})
	if len(out.RestingHR) != 0 {
		t.Errorf("want no resting proxy from a single reading, got %+v", out.RestingHR)
	}
	if len(out.DailyHR) != 1 || out.DailyHR[0].Min != 103 {
		t.Errorf("DailyHR should still record the reading: %+v", out.DailyHR)
	}
}
