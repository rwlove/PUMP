package api

import (
	"log/slog"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/models"
)

// ─── gym touchscreen context (GET /api/gym/context) ────────────────────────────
//
// Everything the /gym/ page's context column shows about one exercise, from
// full history: the workout page itself only carries its display window. The
// numbers use the Stats page's formulas so the two never disagree:
//
//   - e1RM is Epley, w × (1 + r/30), over sets with weight and reps > 0
//     (stats.js computePRs); the per-day trend keeps each day's best set
//     (overloadDaily).
//   - Muscle sets credit every set to its exercise's focus muscles, primary
//     ×1.0 and secondary ×0.5, keyed by muscle name (the Balance tab's muscle
//     view), over a 7-day window that includes the day.
//   - Recovery's typical interval is the median of the last 8 gaps between
//     sessions, needing 3 sessions; Fresh < 60% of it, Due to 130%, Overdue
//     past that (the Recovery tab).
//
// Pending (unconfirmed CV) sets are excluded, as on Stats, and so is anything
// dated after the day asked about, so a past day shows what was known then.

const (
	gymHistorySessions  = 5  // earlier sessions listed under "last time"
	gymTrendDays        = 90 // per-day e1RM trend window
	gymBodyDays         = 7  // muscle-sets window
	gymRecoveryMinSess  = 3  // RECOVERY_MIN_SESSIONS
	gymRecoveryRecentGp = 8  // RECOVERY_RECENT_GAPS
)

// GymExercise is the catalog entry, with its focus muscles.
type GymExercise struct {
	ID         int                  `json:"ID"`
	Name       string               `json:"Name"`
	Group      string               `json:"Group"`
	Color      string               `json:"Color"`
	Descr      string               `json:"Descr"`
	Unilateral bool                 `json:"Unilateral"`
	Voltra     bool                 `json:"Voltra"`
	Bodyweight bool                 `json:"Bodyweight"`
	Muscles    []models.FocusMuscle `json:"Muscles"`
}

// GymSet is one logged set: weight as logged, and reps.
type GymSet struct {
	Weight float64 `json:"Weight"`
	Reps   int     `json:"Reps"`
}

// GymSession is one day's sets of the exercise, in logged order.
type GymSession struct {
	Date string   `json:"Date"`
	Sets []GymSet `json:"Sets"`
}

// GymRecord is a record set and the day it was set.
type GymRecord struct {
	Weight float64 `json:"Weight"`
	Reps   int     `json:"Reps"`
	E1RM   float64 `json:"E1RM"`
	Date   string  `json:"Date"`
}

// GymRecords are the exercise's all-time bests up to the day. Nil when no set
// has both weight and reps.
type GymRecords struct {
	BestE1RM *GymRecord `json:"BestE1RM"`
	Heaviest *GymRecord `json:"Heaviest"`
}

// GymTrendPoint is one day's best estimated 1RM.
type GymTrendPoint struct {
	Date string  `json:"Date"`
	E1RM float64 `json:"E1RM"`
}

// GymMuscleSets is one of the exercise's focus muscles and the sets credited to
// it, by any exercise, in the body window.
type GymMuscleSets struct {
	Name    string  `json:"Name"`
	Group   string  `json:"Group"`
	Primary bool    `json:"Primary"`
	Sets    float64 `json:"Sets"`
}

// GymRecovery is the exercise's row of the Recovery tab. Interval is 0 and
// Status "New" until there are enough sessions to judge.
type GymRecovery struct {
	Last      string  `json:"Last"`
	DaysSince int     `json:"DaysSince"`
	Sessions  int     `json:"Sessions"`
	Interval  float64 `json:"Interval"`
	Status    string  `json:"Status"` // Fresh | Due | Overdue | New
}

// GymContext is the GET /api/gym/context response. History is the last few
// sessions before the day, newest first; Sessions is every session before the
// day, oldest first, for the page's charts.
type GymContext struct {
	Date     string          `json:"Date"`
	Exercise GymExercise     `json:"Exercise"`
	History  []GymSession    `json:"History"`
	Sessions []GymSession    `json:"Sessions"`
	Records  GymRecords      `json:"Records"`
	Trend    []GymTrendPoint `json:"Trend"`
	BodyDays int             `json:"BodyDays"`
	Body     []GymMuscleSets `json:"Body"`
	Recovery *GymRecovery    `json:"Recovery"`
}

// getGymContext serves GET /api/gym/context?name=<exercise>[&date=YYYY-MM-DD].
// date is the day being viewed (the browser's, so its timezone wins) and
// defaults to the server's today.
func getGymContext(c *gin.Context) {
	// Matched exactly, not trimmed: catalog names can carry stray whitespace
	// and sets key on the name as stored.
	name := c.Query("name")
	if strings.TrimSpace(name) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name is required"})
		return
	}
	date := c.Query("date")
	if date == "" {
		date = time.Now().Format("2006-01-02")
	} else if _, err := time.Parse("2006-01-02", date); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "date must be YYYY-MM-DD"})
		return
	}

	ctx := c.Request.Context()
	exs, err := dataStore.SelectEx(ctx)
	if err != nil {
		slog.Error("getGymContext: SelectEx failed", slog.Any("error", err))
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	found := false
	for _, ex := range exs {
		if ex.Name == name {
			found = true
			break
		}
	}
	if !found {
		c.JSON(http.StatusNotFound, gin.H{"error": "no exercise named " + name})
		return
	}
	sets, err := dataStore.SelectSet(ctx)
	if err != nil {
		slog.Error("getGymContext: SelectSet failed", slog.Any("error", err))
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	muscles, err := dataStore.SelectAllExerciseMuscles(ctx)
	if err != nil {
		slog.Error("getGymContext: SelectAllExerciseMuscles failed", slog.Any("error", err))
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, buildGymContext(name, date, exs, sets, muscles))
}

// buildGymContext computes the response from catalog, sets and the
// exercise→muscle map. name must be in exs.
func buildGymContext(name, date string, exs []models.Exercise, sets []models.Set, muscles map[int][]models.FocusMuscle) GymContext {
	exByName := make(map[string]models.Exercise, len(exs))
	for _, ex := range exs {
		exByName[ex.Name] = ex
	}
	ex := exByName[name]
	fms := muscles[ex.ID]
	if fms == nil {
		fms = []models.FocusMuscle{}
	}
	out := GymContext{
		Date: date,
		Exercise: GymExercise{
			ID: ex.ID, Name: ex.Name, Group: ex.Group, Color: ex.Color, Descr: ex.Descr,
			Unilateral: ex.Unilateral, Voltra: ex.Voltra, Bodyweight: ex.Bodyweight,
			Muscles: fms,
		},
		History:  []GymSession{},
		Sessions: []GymSession{},
		Trend:    []GymTrendPoint{},
		BodyDays: gymBodyDays,
		Body:     []GymMuscleSets{},
	}

	// Confirmed sets up to the day, in date then logged order.
	known := make([]models.Set, 0, len(sets))
	for _, s := range sets {
		if !s.Pending && s.Date <= date {
			known = append(known, s)
		}
	}
	sort.SliceStable(known, func(i, j int) bool {
		a, b := known[i], known[j]
		if a.Date != b.Date {
			return a.Date < b.Date
		}
		if a.Position != b.Position {
			return a.Position < b.Position
		}
		return a.ID < b.ID
	})

	trendFrom := addDays(date, -(gymTrendDays - 1))
	bodyFrom := addDays(date, -(gymBodyDays - 1))
	byDate := map[string][]GymSet{}
	var dates []string // this exercise's session dates, ascending
	trend := map[string]GymRecord{}
	credit := map[string]float64{}

	for _, s := range known {
		w := s.Weight.InexactFloat64()
		if s.Date >= bodyFrom {
			if sx, ok := exByName[s.Name]; ok {
				for _, m := range muscles[sx.ID] {
					if m.Primary {
						credit[m.Name] += 1.0
					} else {
						credit[m.Name] += 0.5
					}
				}
			}
		}
		if s.Name != name {
			continue
		}
		if _, seen := byDate[s.Date]; !seen {
			dates = append(dates, s.Date)
		}
		byDate[s.Date] = append(byDate[s.Date], GymSet{Weight: w, Reps: s.Reps})

		if w <= 0 || s.Reps <= 0 {
			continue
		}
		rec := GymRecord{Weight: w, Reps: s.Reps, E1RM: w * (1 + float64(s.Reps)/30), Date: s.Date}
		// Strictly greater: the earliest set keeps a tied record.
		if out.Records.BestE1RM == nil || rec.E1RM > out.Records.BestE1RM.E1RM {
			r := rec
			out.Records.BestE1RM = &r
		}
		if h := out.Records.Heaviest; h == nil || w > h.Weight || (w == h.Weight && s.Reps > h.Reps) {
			r := rec
			out.Records.Heaviest = &r
		}
		if s.Date >= trendFrom {
			if t, ok := trend[s.Date]; !ok || rec.E1RM > t.E1RM {
				trend[s.Date] = rec
			}
		}
	}

	// History: the most recent sessions before the day, newest first.
	for i := len(dates) - 1; i >= 0 && len(out.History) < gymHistorySessions; i-- {
		if dates[i] < date {
			out.History = append(out.History, GymSession{Date: dates[i], Sets: byDate[dates[i]]})
		}
	}
	for _, d := range dates {
		if d < date {
			out.Sessions = append(out.Sessions, GymSession{Date: d, Sets: byDate[d]})
		}
		if t, ok := trend[d]; ok {
			out.Trend = append(out.Trend, GymTrendPoint{Date: d, E1RM: t.E1RM})
		}
	}
	for _, m := range fms {
		out.Body = append(out.Body, GymMuscleSets{Name: m.Name, Group: m.Group, Primary: m.Primary, Sets: credit[m.Name]})
	}
	out.Recovery = gymRecovery(dates, date)
	return out
}

// gymRecovery is the Recovery tab's judgement for one exercise's session dates
// (ascending, none after date). Nil when it has never been done.
func gymRecovery(dates []string, date string) *GymRecovery {
	if len(dates) == 0 {
		return nil
	}
	last := dates[len(dates)-1]
	r := &GymRecovery{Last: last, DaysSince: dayDiff(last, date), Sessions: len(dates), Status: "New"}
	if len(dates) < gymRecoveryMinSess {
		return r
	}
	recent := dates
	if len(recent) > gymRecoveryRecentGp+1 {
		recent = recent[len(recent)-(gymRecoveryRecentGp+1):]
	}
	gaps := make([]float64, 0, len(recent)-1)
	for i := 1; i < len(recent); i++ {
		gaps = append(gaps, float64(dayDiff(recent[i-1], recent[i])))
	}
	r.Interval = math.Max(1, medianFloat(gaps))
	switch ratio := float64(r.DaysSince) / r.Interval; {
	case ratio < 0.6:
		r.Status = "Fresh"
	case ratio < 1.3:
		r.Status = "Due"
	default:
		r.Status = "Overdue"
	}
	return r
}

func medianFloat(nums []float64) float64 {
	a := append([]float64(nil), nums...)
	sort.Float64s(a)
	m := len(a) / 2
	if len(a)%2 == 1 {
		return a[m]
	}
	return (a[m-1] + a[m]) / 2
}

// addDays shifts a YYYY-MM-DD date by n calendar days.
func addDays(date string, n int) string {
	t, err := time.Parse("2006-01-02", date)
	if err != nil {
		return date
	}
	return t.AddDate(0, 0, n).Format("2006-01-02")
}

// dayDiff is the number of calendar days from a to b (YYYY-MM-DD).
func dayDiff(a, b string) int {
	ta, errA := time.Parse("2006-01-02", a)
	tb, errB := time.Parse("2006-01-02", b)
	if errA != nil || errB != nil {
		return 0
	}
	return int(math.Round(tb.Sub(ta).Hours() / 24))
}
