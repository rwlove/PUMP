package web

import (
	"bytes"
	"html/template"
	"strings"
	"testing"

	"github.com/rwlove/PUMP/internal/models"
)

// TestWallTemplateRendersQueue renders wall.html with and without a training
// queue. The "Next up" panel is filled client-side from window._wallQueue, so
// the queued render must carry the current session's items in the script and
// the (initially hidden) panel container; the freestyle render serializes a
// null queue, which wall.js treats as "no panel".
func TestWallTemplateRendersQueue(t *testing.T) {
	tmpl, err := template.New("").Funcs(templateFuncs()).ParseFS(templFS, "templates/*")
	if err != nil {
		t.Fatalf("ParseFS: %v", err)
	}

	back := models.PrescribedSession{
		ID: 7, Label: "Back", Status: "committed", Position: 1,
		Items: []models.PrescribedItem{
			{ExerciseName: "Lat Pulldown", Color: "#123", TargetSets: 4, TargetRepsLow: 10, TargetRepsHigh: 12},
		},
	}
	queued := models.GuiData{
		Queue: &models.QueuePlan{
			ProgramID: 1, CursorPosition: 1,
			Current:  back,
			Sessions: []models.PrescribedSession{back},
		},
		Completions: []models.SessionCompletion{{Date: "2026-10-20", Label: "Legs"}},
	}
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, "wall.html", queued); err != nil {
		t.Fatalf("execute wall.html (queued): %v", err)
	}
	out := buf.String()
	for _, want := range []string{`id="wallPlan"`, "window._wallQueue", "Lat Pulldown",
		"TargetRepsHigh", "window._wallCompletions", "2026-10-20"} {
		if !strings.Contains(out, want) {
			t.Errorf("queued wall render missing %q", want)
		}
	}

	var buf2 bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf2, "wall.html", models.GuiData{}); err != nil {
		t.Fatalf("execute wall.html (freestyle): %v", err)
	}
	// html/template pads a JS-context value with spaces: "=  null ;".
	if !strings.Contains(strings.Join(strings.Fields(buf2.String()), " "), "window._wallQueue = null ;") {
		t.Error("freestyle wall render should serialize a null queue")
	}
}
