package api

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/shopspring/decimal"

	"github.com/rwlove/PUMP/internal/models"
)

func gymSet(id int, date, name string, w float64, reps int) models.Set {
	return models.Set{ID: id, Date: date, Name: name, Weight: decimal.NewFromFloat(w), Reps: reps, Position: id}
}

var gymExs = []models.Exercise{
	{ID: 1, Name: "Bench Press", Group: "Chest", Color: "#e33"},
	{ID: 2, Name: "Overhead Press", Group: "Deltoids"},
	{ID: 3, Name: "Squat", Group: "Legs"},
	{ID: 4, Name: "Side Leg Lifts ", Group: "Legs"}, // stray trailing space, as in the live catalog
}

var gymMuscles = map[int][]models.FocusMuscle{
	1: {{MuscleID: 10, Group: "Chest", Name: "Pectorals", Primary: true}, {MuscleID: 20, Group: "Arms", Name: "Triceps"}},
	2: {{MuscleID: 30, Group: "Deltoids", Name: "Front Delts", Primary: true}, {MuscleID: 20, Group: "Arms", Name: "Triceps"}},
	3: {{MuscleID: 40, Group: "Legs", Name: "Quads", Primary: true}},
}

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

// e1RM is Epley over sets with weight and reps > 0, the earliest set keeps a
// tie, and pending or later-dated sets never count — stats.js computePRs.
func TestGymContext_Records(t *testing.T) {
	pending := gymSet(9, "2026-12-01", "Bench Press", 300, 5)
	pending.Pending = true
	sets := []models.Set{
		gymSet(1, "2026-11-01", "Bench Press", 135, 10), // 180
		gymSet(2, "2026-11-08", "Bench Press", 150, 6),  // 180, tie → keeps 11-01
		gymSet(3, "2026-11-15", "Bench Press", 160, 2),  // heaviest
		gymSet(4, "2026-11-15", "Bench Press", 0, 20),   // no weight: ignored
		pending,
		gymSet(5, "2026-12-30", "Bench Press", 400, 1), // after the day
	}
	got := buildGymContext("Bench Press", "2026-12-29", gymExs, sets, gymMuscles)

	b := got.Records.BestE1RM
	if b == nil || !near(b.E1RM, 180) || b.Date != "2026-11-01" || b.Weight != 135 {
		t.Fatalf("BestE1RM = %+v, want 135×10 = 180 on 2026-11-01", b)
	}
	h := got.Records.Heaviest
	if h == nil || h.Weight != 160 || h.Reps != 2 {
		t.Fatalf("Heaviest = %+v, want 160×2", h)
	}
}

// No set with weight and reps: no records, and empty lists, not nulls.
func TestGymContext_EmptyIsArrays(t *testing.T) {
	got := buildGymContext("Squat", "2026-12-29", gymExs, nil, gymMuscles)
	if got.Records.BestE1RM != nil || got.Records.Heaviest != nil || got.Recovery != nil {
		t.Fatalf("records/recovery = %+v %+v, want nil", got.Records, got.Recovery)
	}
	raw, _ := json.Marshal(got)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	for _, k := range []string{"History", "Sessions", "Trend", "Body"} {
		if _, ok := m[k].([]any); !ok {
			t.Fatalf("%s = %v, want a JSON array", k, m[k])
		}
	}
}

// History lists the most recent earlier sessions, newest first, capped, with
// each day's sets in logged (position) order; the day itself is not history.
func TestGymContext_History(t *testing.T) {
	var sets []models.Set
	id := 0
	for _, d := range []string{"2026-12-01", "2026-12-05", "2026-12-09", "2026-12-13", "2026-12-17", "2026-12-21", "2026-12-29"} {
		id++
		sets = append(sets, gymSet(id, d, "Bench Press", 100, 8))
	}
	// Logged out of id order on 12-21: position puts 90×10 first.
	late := gymSet(50, "2026-12-21", "Bench Press", 90, 10)
	late.Position = 0
	sets = append(sets, late)

	got := buildGymContext("Bench Press", "2026-12-29", gymExs, sets, gymMuscles)
	if len(got.History) != gymHistorySessions {
		t.Fatalf("history has %d sessions, want %d", len(got.History), gymHistorySessions)
	}
	if got.History[0].Date != "2026-12-21" || got.History[4].Date != "2026-12-05" {
		t.Fatalf("history dates = %s … %s, want 2026-12-21 … 2026-12-05", got.History[0].Date, got.History[4].Date)
	}
	if s := got.History[0].Sets; len(s) != 2 || s[0].Weight != 90 {
		t.Fatalf("12-21 sets = %+v, want 90×10 first", s)
	}
	// Sessions: every earlier one, oldest first, uncapped.
	if n := len(got.Sessions); n != 6 || got.Sessions[0].Date != "2026-12-01" || got.Sessions[5].Date != "2026-12-21" {
		t.Fatalf("sessions = %d (%+v), want 6 from 12-01 to 12-21", n, got.Sessions)
	}
	if s := got.Sessions[5].Sets; len(s) != 2 || s[0].Weight != 90 {
		t.Fatalf("12-21 session sets = %+v, want 90×10 first", s)
	}
}

// The trend keeps each day's best e1RM over 90 days including the day.
func TestGymContext_Trend(t *testing.T) {
	sets := []models.Set{
		gymSet(1, "2026-09-30", "Bench Press", 200, 1), // 91 days back: out
		gymSet(2, "2026-10-01", "Bench Press", 100, 3), // day -89: in
		gymSet(3, "2026-12-29", "Bench Press", 100, 6),
		gymSet(4, "2026-12-29", "Bench Press", 120, 3), // 132 > 120
	}
	got := buildGymContext("Bench Press", "2026-12-29", gymExs, sets, gymMuscles)
	if len(got.Trend) != 2 || got.Trend[0].Date != "2026-10-01" || !near(got.Trend[1].E1RM, 132) {
		t.Fatalf("trend = %+v, want [2026-10-01, 2026-12-29 @ 132]", got.Trend)
	}
}

// Muscle sets credit every exercise's sets to its muscles, primary ×1.0 and
// secondary ×0.5, over the 7 days including the day — the Balance tab.
func TestGymContext_BodyCredit(t *testing.T) {
	sets := []models.Set{
		gymSet(1, "2026-12-29", "Bench Press", 135, 8),
		gymSet(2, "2026-12-29", "Bench Press", 135, 8),
		gymSet(3, "2026-12-23", "Overhead Press", 95, 8), // day -6: in, triceps +0.5
		gymSet(4, "2026-12-22", "Overhead Press", 95, 8), // day -7: out
		gymSet(5, "2026-12-29", "Squat", 185, 5),         // no shared muscle
		gymSet(6, "2026-12-29", "Retired Lift", 50, 5),   // not in the catalog
	}
	got := buildGymContext("Bench Press", "2026-12-29", gymExs, sets, gymMuscles)
	want := map[string]float64{"Pectorals": 2, "Triceps": 1.5}
	if len(got.Body) != 2 {
		t.Fatalf("body = %+v, want Bench Press's two muscles", got.Body)
	}
	for _, m := range got.Body {
		if !near(m.Sets, want[m.Name]) {
			t.Fatalf("%s = %v sets, want %v", m.Name, m.Sets, want[m.Name])
		}
	}
	if !got.Body[0].Primary || got.Body[1].Primary {
		t.Fatalf("primary flags = %+v, want primary first", got.Body)
	}
}

// Recovery: median of the last 8 gaps, needing 3 sessions; Fresh < 0.6 of it,
// Due < 1.3, else Overdue — the Recovery tab.
func TestGymRecovery(t *testing.T) {
	cases := []struct {
		dates    []string
		day      string
		interval float64
		status   string
	}{
		{[]string{"2026-12-01", "2026-12-05"}, "2026-12-29", 0, "New"},
		// gaps 4, 4 → 4; 2 days since → 0.5 Fresh
		{[]string{"2026-12-01", "2026-12-05", "2026-12-09"}, "2026-12-11", 4, "Fresh"},
		// gaps 2, 6 → even count, median 4; 5 days → 1.25 Due
		{[]string{"2026-12-01", "2026-12-03", "2026-12-09"}, "2026-12-14", 4, "Due"},
		// 6 days → 1.5 Overdue
		{[]string{"2026-12-01", "2026-12-03", "2026-12-09"}, "2026-12-15", 4, "Overdue"},
		// same-day gaps floor at 1
		{[]string{"2026-12-01", "2026-12-01", "2026-12-01"}, "2026-12-01", 1, "Fresh"},
	}
	for _, tc := range cases {
		r := gymRecovery(tc.dates, tc.day)
		if r == nil || !near(r.Interval, tc.interval) || r.Status != tc.status {
			t.Errorf("gymRecovery(%v, %s) = %+v, want interval %v %s", tc.dates, tc.day, r, tc.interval, tc.status)
		}
	}
	// Only the last 8 gaps count: nine older 30-day gaps would make the
	// median of all 17 gaps 30; the last eight are 2 days each.
	dates := []string{"2026-01-01"}
	for i := 0; i < 9; i++ {
		dates = append(dates, addDays(dates[len(dates)-1], 30))
	}
	for i := 0; i < 8; i++ {
		dates = append(dates, addDays(dates[len(dates)-1], 2))
	}
	if r := gymRecovery(dates, dates[len(dates)-1]); !near(r.Interval, 2) {
		t.Errorf("interval = %v, want 2 from the last 8 gaps", r.Interval)
	}
}

// gymStore serves the catalog, sets and muscle map to the handler.
type gymStore struct {
	*gateStore
	exs  []models.Exercise
	sets []models.Set
}

func (g *gymStore) SelectEx(context.Context) ([]models.Exercise, error) { return g.exs, nil }
func (g *gymStore) SelectSet(context.Context) ([]models.Set, error)     { return g.sets, nil }
func (g *gymStore) SelectAllExerciseMuscles(context.Context) (map[int][]models.FocusMuscle, error) {
	return gymMuscles, nil
}

func serveGym(t *testing.T, url string) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	prev := dataStore
	t.Cleanup(func() { dataStore = prev })
	dataStore = &gymStore{gateStore: &gateStore{}, exs: gymExs, sets: []models.Set{gymSet(1, "2026-12-28", "Bench Press", 135, 8)}}
	r := gin.New()
	r.GET("/api/gym/context", getGymContext)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, url, nil))
	return w
}

func TestGetGymContext_Handler(t *testing.T) {
	for _, tc := range []struct {
		url  string
		code int
	}{
		{"/api/gym/context", http.StatusBadRequest},
		{"/api/gym/context?name=Bench+Press&date=12/29/2026", http.StatusBadRequest},
		{"/api/gym/context?name=+", http.StatusBadRequest},
		{"/api/gym/context?name=Nope", http.StatusNotFound},
		{"/api/gym/context?name=Side+Leg+Lifts+", http.StatusOK},
		{"/api/gym/context?name=Bench+Press&date=2026-12-29", http.StatusOK},
	} {
		if w := serveGym(t, tc.url); w.Code != tc.code {
			t.Errorf("GET %s = %d, want %d (%s)", tc.url, w.Code, tc.code, w.Body.String())
		}
	}
	var got GymContext
	w := serveGym(t, "/api/gym/context?name=Bench+Press&date=2026-12-29")
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Exercise.Name != "Bench Press" || len(got.Exercise.Muscles) != 2 || len(got.History) != 1 || got.Recovery.DaysSince != 1 {
		t.Fatalf("body = %+v", got)
	}
}
