package web

import (
	"bytes"
	"html/template"
	"strings"
	"testing"

	"github.com/shopspring/decimal"

	"github.com/rwlove/PUMP/internal/models"
)

// workoutDOMContract is the markup index.js and voltra.js look up by id. The
// gym page renders the workout page's own partials so these exist on both;
// a page missing one would leave its logging half-wired.
var workoutDOMContract = []string{
	`id="todayEx"`, `id="emptyState"`, `id="saveStatus"`, `id="saveErrorBanner"`,
	`id="formDate"`, `id="realDate"`, `id="dateDisplayBtn"`, `id="barSaveError"`,
	`id="exercisePicker"`, `id="groupSelector"`, `id="exerciseListBody"`, `id="exSearch"`,
	`id="exModal"`, `id="logWeightModal"`, `id="feedbackModal"`, `id="undoToast"`,
	`id="routineMenu"`, `id="weekStreak"`, "window._allSets", "window._autoLog", "voltraInit()",
}

func renderPage(t *testing.T, name string, d models.GuiData) string {
	t.Helper()
	tmpl, err := template.New("").Funcs(templateFuncs()).ParseFS(templFS, "templates/*")
	if err != nil {
		t.Fatalf("ParseFS: %v", err)
	}
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, name, d); err != nil {
		t.Fatalf("execute %s: %v", name, err)
	}
	return buf.String()
}

func gymTestData(queued bool) models.GuiData {
	d := models.GuiData{
		GroupMap:   []string{"Back", "Legs"},
		ServerDate: "2026-12-29",
		Version:    "v9.9.9",
	}
	d.ExData.Exs = []models.Exercise{
		{ID: 1, Group: "Back", Name: "Lat Pulldown", Color: "#123456", Weight: decimal.NewFromInt(120), Reps: 10},
		{ID: 2, Group: "Legs", Name: "Squat", Color: "#abcdef", Weight: decimal.NewFromInt(225), Reps: 5},
	}
	if queued {
		back := models.PrescribedSession{ID: 7, Label: "Back", Status: "committed", Position: 1,
			Items: []models.PrescribedItem{{ExerciseName: "Lat Pulldown", TargetSets: 4, TargetRepsLow: 10, TargetRepsHigh: 12}}}
		d.Queue = &models.QueuePlan{ProgramID: 1, CursorPosition: 1, Current: back, Sessions: []models.PrescribedSession{back}}
	}
	return d
}

func TestGymPageCarriesWorkoutDOMContract(t *testing.T) {
	for _, queued := range []bool{false, true} {
		d := gymTestData(queued)
		for _, page := range []string{"index.html", "gym.html"} {
			out := renderPage(t, page, d)
			for _, want := range workoutDOMContract {
				if !strings.Contains(out, want) {
					t.Errorf("%s (queued=%v) missing %q", page, queued, want)
				}
			}
			// Plan controls appear only with a training queue, on both pages.
			for _, want := range []string{`id="planHeader"`, `id="queueLoadBtn"`} {
				if got := strings.Contains(out, want); got != queued {
					t.Errorf("%s (queued=%v): has %q = %v", page, queued, want, got)
				}
			}
		}
	}
}

func TestGymPageKioskExtras(t *testing.T) {
	out := renderPage(t, "gym.html", gymTestData(true))
	for _, want := range []string{
		`id="gymKeypad"`, `id="gymPick"`, `id="gymKeys"`, `id="gymRest"`, `id="gymDeck"`, `id="gymSleep"`,
		`id="gymRail"`, `id="gymDrawer"`, "js/gym-charts.js", "js/gym.js", "js/wall-events.js", "js/index.js", "js/voltra.js", "css/gym.css",
		"window._gymBuildSHA", "v9.9.9", "Lat Pulldown",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("gym.html missing %q", want)
		}
	}
	// Each id exactly once: the partials must not be rendered twice.
	for _, id := range []string{`id="todayEx"`, `id="exercisePicker"`, `id="exModal"`, `id="planHeader"`, `id="weekStreak"`} {
		if n := strings.Count(out, id); n != 1 {
			t.Errorf("gym.html has %d of %s, want 1", n, id)
		}
	}
	// The kiosk extras stay off the phone page.
	if strings.Contains(renderPage(t, "index.html", gymTestData(true)), "gymKeypad") {
		t.Error("index.html should not carry the gym keypad")
	}
}
