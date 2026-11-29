package web

import (
	"context"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/models"
)

// exSaveStore is the config tests' fakeStore with a controllable UpdateEx /
// InsertEx, enough to drive saveExerciseHandler.
type exSaveStore struct {
	fakeStore
	found     bool
	updateErr error
	inserted  int
	updated   []models.Exercise
}

func (s *exSaveStore) UpdateEx(_ context.Context, ex models.Exercise) (bool, error) {
	s.updated = append(s.updated, ex)
	return s.found, s.updateErr
}
func (s *exSaveStore) InsertEx(context.Context, models.Exercise) (int, error) {
	s.inserted++
	return 999, nil
}

func postExercise(t *testing.T, form url.Values, asJSON bool) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("POST", "/exercise/", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if asJSON {
		req.Header.Set("Accept", "application/json")
	}
	w := httptest.NewRecorder()
	r := gin.New()
	r.POST("/exercise/", saveExerciseHandler)
	r.ServeHTTP(w, req)
	return w
}

func exForm(id, name, weight string) url.Values {
	return url.Values{"id": {id}, "name": {name}, "group": {"Back"}, "color": {"#123456"},
		"weight": {weight}, "reps": {"10"}}
}

// TestSaveExerciseJSONAutosave covers the edit page's fetch path.
func TestSaveExerciseJSONAutosave(t *testing.T) {
	gin.SetMode(gin.TestMode)

	t.Run("success returns the saved id as JSON, no redirect", func(t *testing.T) {
		s := &exSaveStore{found: true}
		defer withFakes(t, s, models.Conf{})()
		w := postExercise(t, exForm("32", "Lat Pulldown", "130"), true)
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"id":32`) {
			t.Fatalf("status=%d body=%s, want 200 with id 32", w.Code, w.Body.String())
		}
		if len(s.updated) != 1 || s.updated[0].Name != "Lat Pulldown" {
			t.Errorf("UpdateEx calls = %+v", s.updated)
		}
	})

	t.Run("bad number is a 400 with an error text", func(t *testing.T) {
		s := &exSaveStore{found: true}
		defer withFakes(t, s, models.Conf{})()
		w := postExercise(t, exForm("32", "Lat Pulldown", "lots"), true)
		if w.Code != 400 || !strings.Contains(w.Body.String(), `"error":"Default weight must be a number."`) {
			t.Errorf("status=%d body=%s", w.Code, w.Body.String())
		}
	})

	t.Run("empty name is rejected", func(t *testing.T) {
		s := &exSaveStore{found: true}
		defer withFakes(t, s, models.Conf{})()
		if w := postExercise(t, exForm("32", "  ", "130"), true); w.Code != 400 {
			t.Errorf("status=%d, want 400", w.Code)
		}
		if len(s.updated) != 0 {
			t.Error("an empty name must not be written")
		}
	})

	t.Run("deleted elsewhere is a 404, never a silent re-create", func(t *testing.T) {
		s := &exSaveStore{found: false}
		defer withFakes(t, s, models.Conf{})()
		w := postExercise(t, exForm("32", "Lat Pulldown", "130"), true)
		if w.Code != 404 || !strings.Contains(w.Body.String(), "no longer exists") {
			t.Errorf("status=%d body=%s, want 404", w.Code, w.Body.String())
		}
		if s.inserted != 0 {
			t.Error("autosave must not insert a replacement exercise")
		}
	})

	t.Run("store failure is a 500 with an error text", func(t *testing.T) {
		s := &exSaveStore{updateErr: errFakeSave}
		defer withFakes(t, s, models.Conf{})()
		w := postExercise(t, exForm("32", "Lat Pulldown", "130"), true)
		if w.Code != 500 || !strings.Contains(w.Body.String(), "couldn't store the change") {
			t.Errorf("status=%d body=%s", w.Code, w.Body.String())
		}
	})

	t.Run("form post keeps the redirect (and creates when new)", func(t *testing.T) {
		s := &exSaveStore{}
		defer withFakes(t, s, models.Conf{})()
		w := postExercise(t, exForm("0", "New Row", "50"), false)
		if w.Code != 302 || s.inserted != 1 {
			t.Errorf("status=%d inserted=%d, want 302 and one insert", w.Code, s.inserted)
		}
	})
}

// groupMoveStore knows the exercise's current group and the muscle catalog,
// and records the focus-muscle set written for it.
type groupMoveStore struct {
	exSaveStore
	written []models.FocusMuscle
}

func (s *groupMoveStore) SelectEx(context.Context) ([]models.Exercise, error) {
	return []models.Exercise{{ID: 32, Name: "Lat Pulldown", Group: "Back", Color: "#123456"}}, nil
}
func (s *groupMoveStore) SelectMuscles(context.Context) ([]models.Muscle, error) {
	return []models.Muscle{{ID: 4, Name: "Lats", Group: "Back"}, {ID: 9, Name: "Biceps", Group: "Arms"}}, nil
}
func (s *groupMoveStore) ReplaceExerciseMuscles(_ context.Context, _ int, fms []models.FocusMuscle) error {
	s.written = fms
	return nil
}

// TestSaveExerciseGroupMoveDemotesPrimaries: moving an exercise to another
// group keeps its old group's primary muscles as secondary focus (they used
// to vanish), and moves its colour out of the old group's band.
func TestSaveExerciseGroupMoveDemotesPrimaries(t *testing.T) {
	gin.SetMode(gin.TestMode)
	s := &groupMoveStore{exSaveStore: exSaveStore{found: true}}
	defer withFakes(t, s, models.Conf{})()
	form := exForm("32", "Lat Pulldown", "130")
	form.Set("group", "Arms")
	form.Add("primary", "4") // Lats, a Back muscle
	if w := postExercise(t, form, true); w.Code != 200 {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if len(s.written) != 1 || s.written[0].MuscleID != 4 || s.written[0].Primary {
		t.Errorf("focus muscles = %+v, want Lats kept as secondary", s.written)
	}
	if len(s.updated) != 1 || s.updated[0].Color == "#123456" {
		t.Errorf("colour not moved to the new group's band: %+v", s.updated)
	}
}
