package web

import (
	"bytes"
	"html/template"
	"strings"
	"testing"
	"time"

	"github.com/rwlove/PUMP/internal/models"
)

func trainingSets(dates ...string) []models.Set {
	out := make([]models.Set, 0, len(dates))
	for _, d := range dates {
		out = append(out, models.Set{Date: d, Name: "Row", Reps: 10})
	}
	return out
}

// Today is Wednesday 2026-11-25, so this week's Monday is 2026-11-23 and the
// 12-week window starts Monday 2026-09-07.
var trainingToday = time.Date(2026, 11, 25, 0, 0, 0, 0, time.Local)

func TestSummarizeTrainingLast7AndBaseline(t *testing.T) {
	got := summarizeTraining(trainingSets(
		"2026-11-25", "2026-11-25", // today, 2 sets
		"2026-11-19", // 6 days back: last day inside Last7
		"2026-11-18", // 7 days back: baseline, not Last7
		"2026-10-22", // 34 days back: last baseline day
		"2026-10-21", // 35 days back: outside both
		"2026-11-26", // tomorrow: ignored
	), trainingToday)

	if len(got.Last7) != 7 || got.Last7[0].Date != "2026-11-19" || got.Last7[6].Date != "2026-11-25" {
		t.Fatalf("Last7 window = %+v", got.Last7)
	}
	if got.Last7[6].Sets != 2 || got.Last7[0].Sets != 1 {
		t.Errorf("Last7 counts = %+v", got.Last7)
	}
	if got.WeekSets != 3 || got.TrainedDays != 2 {
		t.Errorf("WeekSets/TrainedDays = %d/%d, want 3/2", got.WeekSets, got.TrainedDays)
	}
	if got.PrevTrainedDays != 2 {
		t.Errorf("PrevTrainedDays = %d, want 2", got.PrevTrainedDays)
	}
}

func TestSummarizeTrainingWeeklyBuckets(t *testing.T) {
	got := summarizeTraining(trainingSets(
		"2026-11-23", "2026-11-25", // this week (Mon + Wed)
		"2026-11-22", // Sunday: belongs to the week of Mon 11-16
		"2026-11-16", // Monday 11-16
		"2026-09-07", // first Monday in the window
		"2026-09-06", // the Sunday before: outside
	), trainingToday)

	if len(got.Weekly) != trainingWeeks {
		t.Fatalf("len(Weekly) = %d, want %d", len(got.Weekly), trainingWeeks)
	}
	if got.Weekly[0].Start != "2026-09-07" || got.Weekly[trainingWeeks-1].Start != "2026-11-23" {
		t.Errorf("week starts = %s .. %s", got.Weekly[0].Start, got.Weekly[trainingWeeks-1].Start)
	}
	for i, w := range got.Weekly {
		if d, _ := time.Parse("2006-01-02", w.Start); d.Weekday() != time.Monday {
			t.Errorf("week %d starts %s, not a Monday", i, w.Start)
		}
	}
	want := map[int]int{0: 1, trainingWeeks - 2: 2, trainingWeeks - 1: 2}
	for i, w := range got.Weekly {
		if w.Sets != want[i] {
			t.Errorf("week %d (%s) = %d sets, want %d", i, w.Start, w.Sets, want[i])
		}
	}
	// Empty weeks are kept as zeros, so a training gap stays on the line.
	if got.Weekly[5].Sets != 0 {
		t.Errorf("gap week should be a zero bucket, got %+v", got.Weekly[5])
	}
}

func TestSummarizeTrainingSundayToday(t *testing.T) {
	sun := time.Date(2026, 11, 29, 15, 30, 0, 0, time.Local) // time of day ignored
	got := summarizeTraining(trainingSets("2026-11-29", "2026-11-23"), sun)
	last := got.Weekly[trainingWeeks-1]
	if last.Start != "2026-11-23" || last.Sets != 2 {
		t.Errorf("current week on a Sunday = %+v, want Mon 2026-11-23 with 2 sets", last)
	}
}

func TestTrainingCutoffCoversBothWindows(t *testing.T) {
	// 12 weeks back from Mon 11-23 is Mon 09-07, earlier than today-34 (10-22).
	if got := trainingCutoff(trainingToday); got != "2026-09-07" {
		t.Errorf("trainingCutoff = %s, want 2026-09-07", got)
	}
}

// TestHealthTemplateRendersTrainingSummary renders health.html with the
// healthPage wrapper: the embedded GuiData fields must still resolve, and the
// training summary (not the raw set list) is what reaches the page.
func TestHealthTemplateRendersTrainingSummary(t *testing.T) {
	tmpl, err := template.New("").Funcs(templateFuncs()).ParseFS(templFS, "templates/*")
	if err != nil {
		t.Fatalf("ParseFS: %v", err)
	}
	var page healthPage
	page.ServerDate = "2026-11-25"
	page.Training = summarizeTraining(trainingSets("2026-11-24"), trainingToday)
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, "health.html", page); err != nil {
		t.Fatalf("execute health.html: %v", err)
	}
	out := buf.String()
	for _, want := range []string{"window._training", `"WeekSets":1`, `"Start":"2026-11-23"`} {
		if !strings.Contains(out, want) {
			t.Errorf("health render missing %q", want)
		}
	}
	if strings.Contains(out, "window.currentSets") {
		t.Error("health page should no longer inline the set history")
	}
}
