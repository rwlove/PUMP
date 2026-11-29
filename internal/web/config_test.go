package web

import (
	"context"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/shopspring/decimal"

	"github.com/rwlove/PUMP/internal/conf"
	"github.com/rwlove/PUMP/internal/models"
	"github.com/rwlove/PUMP/internal/store"
)

// fakeStore records SaveAppConfig calls and satisfies store.Store just
// enough for saveConfigHandler.
type fakeStore struct {
	mu    sync.Mutex
	saved []models.Conf
	fail  error
}

func (f *fakeStore) SaveAppConfig(ctx context.Context, cfg models.Conf) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return f.fail
	}
	f.saved = append(f.saved, cfg)
	return nil
}
func (f *fakeStore) GetAppConfig(ctx context.Context) (models.Conf, bool, error) {
	return models.Conf{}, false, nil
}

// Unused-by-this-test Store methods — return zero values so the interface
// is satisfied without pulling in a real DB.
func (f *fakeStore) SelectEx(context.Context) ([]models.Exercise, error)    { return nil, nil }
func (f *fakeStore) InsertEx(context.Context, models.Exercise) (int, error) { return 0, nil }
func (f *fakeStore) UpdateEx(context.Context, models.Exercise) (bool, error) {
	return false, nil
}
func (f *fakeStore) DeleteEx(context.Context, int) error                               { return nil }
func (f *fakeStore) UpdateExColor(context.Context, int, string) error                  { return nil }
func (f *fakeStore) SelectSet(context.Context) ([]models.Set, error)                   { return nil, nil }
func (f *fakeStore) SelectSetsSince(context.Context, string) ([]models.Set, error)     { return nil, nil }
func (f *fakeStore) SelectSetsOn(context.Context, string) ([]models.Set, error)        { return nil, nil }
func (f *fakeStore) BulkReplaceSetsByDate(context.Context, string, []models.Set) error { return nil }
func (f *fakeStore) ReorderSets(context.Context, string, []int) error                  { return nil }
func (f *fakeStore) LastPerformed(context.Context) (map[string]models.ExerciseRecency, error) {
	return nil, nil
}
func (f *fakeStore) SelectMuscles(context.Context) ([]models.Muscle, error) { return nil, nil }
func (f *fakeStore) InsertMuscle(context.Context, models.Muscle) error      { return nil }
func (f *fakeStore) DeleteMuscle(context.Context, int) error                { return nil }
func (f *fakeStore) SelectGroups(context.Context) ([]models.Group, error)   { return nil, nil }
func (f *fakeStore) InsertGroup(context.Context, string) error              { return nil }
func (f *fakeStore) RenameGroup(context.Context, string, string) error      { return nil }
func (f *fakeStore) DeleteGroup(context.Context, string) (int, error)       { return 0, nil }
func (f *fakeStore) ReorderGroups(context.Context, []string) error          { return nil }
func (f *fakeStore) SelectExerciseMuscles(context.Context, int) ([]models.FocusMuscle, error) {
	return nil, nil
}
func (f *fakeStore) ReplaceExerciseMuscles(context.Context, int, []models.FocusMuscle) error {
	return nil
}
func (f *fakeStore) SelectAllExerciseMuscles(context.Context) (map[int][]models.FocusMuscle, error) {
	return nil, nil
}
func (f *fakeStore) SelectMeasurements(context.Context) ([]models.Measurement, error) {
	return nil, nil
}
func (f *fakeStore) InsertMeasurement(context.Context, models.Measurement) error { return nil }
func (f *fakeStore) DeleteMeasurement(context.Context, int) error                { return nil }
func (f *fakeStore) SelectRoutines(context.Context) ([]models.Routine, error)    { return nil, nil }
func (f *fakeStore) InsertRoutine(context.Context, string, string) (int, error)  { return 0, nil }
func (f *fakeStore) UpdateRoutine(context.Context, int, string, string) error    { return nil }
func (f *fakeStore) DeleteRoutine(context.Context, int) error                    { return nil }
func (f *fakeStore) ReplaceRoutineItems(context.Context, int, []models.RoutineItem) error {
	return nil
}
func (f *fakeStore) GetSet(context.Context, int) (models.Set, error) { return models.Set{}, nil }
func (f *fakeStore) InsertSet(context.Context, models.Set) (models.Set, error) {
	return models.Set{}, nil
}
func (f *fakeStore) UpdateSet(context.Context, int, models.SetUpdate) (models.Set, error) {
	return models.Set{}, nil
}
func (f *fakeStore) DeleteSet(context.Context, int) (string, error) { return "", nil }
func (f *fakeStore) SelectW(context.Context) ([]models.BodyWeight, error) {
	return nil, nil
}
func (f *fakeStore) InsertW(context.Context, models.BodyWeight) (models.WeightInsert, error) {
	return models.WeightInsert{}, nil
}
func (f *fakeStore) DeleteW(context.Context, int) error { return nil }

var _ store.Store = (*fakeStore)(nil)

// swap in/out dataStore + a known conf so tests are hermetic.
func withFakes(t *testing.T, s store.Store, base models.Conf) func() {
	t.Helper()
	origDS := dataStore
	dataStore = s
	conf.Set(base)
	return func() { dataStore = origDS; conf.Set(models.Conf{}) }
}

func TestSaveConfigHandler_PersistsToStore(t *testing.T) {
	gin.SetMode(gin.TestMode)
	fs := &fakeStore{}
	defer withFakes(t, fs, models.Conf{Color: "dark", PageStep: 10})()

	form := url.Values{
		"color":       {"light"},
		"pagestep":    {"25"},
		"displaydays": {"90"},
		"autofill":    {"on"},
		"cvautolog":   {"on"},
	}
	req := httptest.NewRequest("POST", "/config/", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	r := gin.New()
	r.POST("/config/", saveConfigHandler)
	r.ServeHTTP(w, req)

	if w.Code != 302 {
		t.Fatalf("status=%d, want 302 (redirect)", w.Code)
	}
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if len(fs.saved) != 1 {
		t.Fatalf("expected 1 SaveAppConfig call, got %d", len(fs.saved))
	}
	saved := fs.saved[0]
	if saved.Color != "light" {
		t.Errorf("Color=%q, want light", saved.Color)
	}
	if saved.PageStep != 25 {
		t.Errorf("PageStep=%d, want 25", saved.PageStep)
	}
	if saved.DisplayDays != 90 {
		t.Errorf("DisplayDays=%d, want 90", saved.DisplayDays)
	}
	if !saved.AutoFill {
		t.Errorf("AutoFill=false, want true")
	}
	if !saved.CVAutoLog {
		t.Errorf("CVAutoLog=false, want true")
	}
	// And conf.Get() must reflect the change immediately (in-memory
	// mutation is the SoT for the current process — persistence is for
	// the next boot).
	got := conf.Get()
	if got.Color != "light" || !got.CVAutoLog || got.PageStep != 25 {
		t.Errorf("conf.Get() didn't reflect the save: %+v", got)
	}
}

func TestSaveConfigHandler_StoreFailureRollsBack(t *testing.T) {
	gin.SetMode(gin.TestMode)
	fs := &fakeStore{fail: errFakeSave}
	defer withFakes(t, fs, models.Conf{Color: "dark"})()

	form := url.Values{"color": {"light"}, "pagestep": {"10"},
		"displaydays": {"30"}, "autofill": {"on"}, "cvautolog": {""}}
	req := httptest.NewRequest("POST", "/config/", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	r := gin.New()
	r.POST("/config/", saveConfigHandler)
	r.ServeHTTP(w, req)

	// A plain form post still redirects back to the page.
	if w.Code != 302 {
		t.Fatalf("status=%d, want 302 (redirect) even when persistence fails", w.Code)
	}
	// The in-memory change is rolled back, so the process keeps serving
	// what's actually stored rather than a value lost on the next restart.
	if conf.Get().Color != "dark" {
		t.Errorf("in-memory Color=%q after a failed persist, want the previous \"dark\"", conf.Get().Color)
	}
}

// errFakeSave is a sentinel error the fakeStore returns; using a package
// var avoids importing errors just for a single sentinel.
var errFakeSave = &fakeSaveError{}

type fakeSaveError struct{}

func (*fakeSaveError) Error() string { return "fake save error" }

// Sanity check: shopspring/decimal isn't inadvertently unused (this test
// file imports it via models.Conf but only exercises it implicitly).
var _ = decimal.Decimal{}
var _ = time.Second

// TestSaveConfigHandler_JSONForAutosave covers the fetch path the Settings
// page autosaves through: Accept: application/json gets the normalized
// values back as JSON (no redirect), and a persistence failure is a 500 so
// the page can show "Not saved · Retry".
func TestSaveConfigHandler_JSONForAutosave(t *testing.T) {
	gin.SetMode(gin.TestMode)
	post := func(fs *fakeStore) *httptest.ResponseRecorder {
		form := url.Values{"color": {"light"}, "pagestep": {"25"},
			"displaydays": {"90"}, "autofill": {"on"}, "cvautolog": {""}}
		req := httptest.NewRequest("POST", "/config/", strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Accept", "application/json")
		w := httptest.NewRecorder()
		r := gin.New()
		r.POST("/config/", saveConfigHandler)
		r.ServeHTTP(w, req)
		return w
	}

	fs := &fakeStore{}
	restore := withFakes(t, fs, models.Conf{Color: "dark", PageStep: 10})
	w := post(fs)
	restore()
	if w.Code != 200 {
		t.Fatalf("status=%d, want 200", w.Code)
	}
	body := w.Body.String()
	for _, want := range []string{`"color":"light"`, `"pagestep":25`, `"displaydays":90`, `"autofill":true`, `"cvautolog":false`} {
		if !strings.Contains(body, want) {
			t.Errorf("JSON body %s missing %s", body, want)
		}
	}

	failing := &fakeStore{fail: errFakeSave}
	defer withFakes(t, failing, models.Conf{Color: "dark", PageStep: 10, DisplayDays: 30})()
	w = post(failing)
	if w.Code != 500 {
		t.Errorf("persist failure: status=%d, want 500", w.Code)
	}
	// The page shows the server's reason, and the change is rolled back.
	if !strings.Contains(w.Body.String(), `"error":"PUMP couldn't store the change`) {
		t.Errorf("persist failure body = %s, want the error text", w.Body.String())
	}
	if got := conf.Get(); got.Color != "dark" || got.PageStep != 10 || got.DisplayDays != 30 {
		t.Errorf("in-memory conf after failed persist = %+v, want the previous values", got)
	}
}
