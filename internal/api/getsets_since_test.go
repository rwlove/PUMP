package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/models"
)

// sinceStore records how getSets reached the store: the ?since= cutoff it
// passed to SelectSetsSince, or that it fell through to the full SelectSet.
type sinceStore struct {
	*gateStore
	since     []models.Set
	cutoff    string
	full      []models.Set
	fullCalls int
}

func (s *sinceStore) SelectSetsSince(_ context.Context, cutoff string) ([]models.Set, error) {
	s.cutoff = cutoff
	return s.since, nil
}

func (s *sinceStore) SelectSet(context.Context) ([]models.Set, error) {
	s.fullCalls++
	return s.full, nil
}

func serveGetSets(t *testing.T, st *sinceStore, url string) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	prev := dataStore
	t.Cleanup(func() { dataStore = prev })
	dataStore = st

	r := gin.New()
	r.GET("/api/sets", getSets)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, url, nil))
	return w
}

// ?since= is passed through to SelectSetsSince and its rows come back as-is,
// pending sets included (the same semantics as the full response; Stats
// filters pending on the client, as statsHandler does on the server).
func TestGetSets_SinceReturnsRange(t *testing.T) {
	st := &sinceStore{gateStore: &gateStore{}, since: []models.Set{
		{ID: 7, Date: "2026-11-01", Name: "Lat Pulldown", Reps: 10},
		{ID: 8, Date: "2026-11-02", Name: "Lat Pulldown", Reps: 8, Pending: true},
	}}
	w := serveGetSets(t, st, "/api/sets?since=2026-11-01")

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	if st.cutoff != "2026-11-01" {
		t.Fatalf("store cutoff = %q, want 2026-11-01", st.cutoff)
	}
	if st.fullCalls != 0 {
		t.Fatalf("full SelectSet called %d times; ?since= must not load all history", st.fullCalls)
	}
	var got []models.Set
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got) != 2 || !got[1].Pending {
		t.Fatalf("body = %+v, want both rows with pending preserved", got)
	}
}

// An empty range is an empty JSON array, not null, so the client can treat
// every successful response as a list.
func TestGetSets_SinceEmptyIsArray(t *testing.T) {
	st := &sinceStore{gateStore: &gateStore{}}
	w := serveGetSets(t, st, "/api/sets?since=2030-01-01")
	if w.Code != http.StatusOK || w.Body.String() != "[]" {
		t.Fatalf("got %d %q, want 200 []", w.Code, w.Body.String())
	}
}

// A malformed ?since= is rejected with 400 before the store is touched.
func TestGetSets_SinceRejectsMalformed(t *testing.T) {
	for _, bad := range []string{"11-01-2026", "2026-13-01", "yesterday", "2026-11-1"} {
		st := &sinceStore{gateStore: &gateStore{}}
		w := serveGetSets(t, st, "/api/sets?since="+bad)
		if w.Code != http.StatusBadRequest {
			t.Errorf("since=%q: status = %d, want 400", bad, w.Code)
		}
		if st.cutoff != "" || st.fullCalls != 0 {
			t.Errorf("since=%q reached the store (cutoff %q, full %d)", bad, st.cutoff, st.fullCalls)
		}
	}
}

// With no query parameter the response is unchanged: the full history from
// SelectSet.
func TestGetSets_NoParamReturnsFullHistory(t *testing.T) {
	st := &sinceStore{gateStore: &gateStore{}, full: []models.Set{
		{ID: 1, Date: "2024-08-27", Name: "Barbell Squats", Reps: 5},
		{ID: 2, Date: "2026-11-27", Name: "Lat Pulldown", Reps: 10},
	}}
	w := serveGetSets(t, st, "/api/sets")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	if st.fullCalls != 1 || st.cutoff != "" {
		t.Fatalf("full calls %d, cutoff %q; want SelectSet once and no range query", st.fullCalls, st.cutoff)
	}
	var got []models.Set
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("body has %d sets, want 2", len(got))
	}
}
