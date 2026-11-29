package web

import (
	"log/slog"
	"net/http"
	"sort"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/rwlove/PUMP/internal/conf"
	"github.com/rwlove/PUMP/internal/models"
)

func statsHandler(c *gin.Context) {
	exs, ok := selectExOr500(c, "statsHandler")
	if !ok {
		return
	}
	// Inline only the recent window the default view (Distribution, last 7
	// days) needs; the page fetches longer ranges from /api/sets?since= or the
	// full history on demand, so page weight no longer grows with history.
	now := time.Now()
	sets, err := dataStore.SelectSetsSince(c.Request.Context(), statsInlineCutoff(now))
	if err != nil {
		slog.Error("statsHandler: SelectSetsSince failed", slog.Any("error", err))
		c.Status(http.StatusInternalServerError)
		return
	}
	sets = confirmedSets(sets)
	weights, ok := selectWeightsOr500(c, "statsHandler")
	if !ok {
		return
	}

	// No re-sort of sets: SelectSetsSince already returns (date, position, id),
	// the performed order. The old unstable sort by date alone scrambled the
	// order of sets within a day (Weight Moved's Set 1 / Set 2 stacking).
	sort.Slice(weights, func(i, j int) bool { return weights[i].Date < weights[j].Date })
	cfg := conf.Get()
	sortExsByRecency(exs, lastPerformed(c, "statsHandler"))

	var guiData models.GuiData
	guiData.Config = cfg
	guiData.Charts = true
	guiData.ExData.Exs = exs
	guiData.ExData.Sets = sets
	guiData.ExData.Weight = weights
	guiData.ServerDate = now.Format("2006-01-02")
	guiData.Health = loadHealthStats(c.Request.Context())
	// Focus muscles per exercise, for the muscle-level Muscle Balance view. Soft
	// failure (nil map) — the tab falls back to the by-group breakdown.
	guiData.ExerciseMuscles, _ = dataStore.SelectAllExerciseMuscles(c.Request.Context())
	// Grip / dead-hang readings for the Grip & Hang tab (soft failure → nil).
	guiData.Measurements, _ = dataStore.SelectMeasurements(c.Request.Context())
	// The training plan, so Recovery can tell lifts the plan has rotated out
	// from ones that are genuinely overdue (soft: nil when there's no plan).
	guiData.Queue = currentQueue(c, "statsHandler")

	c.HTML(http.StatusOK, "stats.html", guiData)
}

// statsInlineDays is how far back /stats/ inlines sets: the 7-day default
// window plus one day of slack, so a browser a timezone behind the server
// still finds its whole "last 7 days" inline. stats.js derives the same
// cutoff from ServerDate (STATS_INLINE_DAYS) and fetches anything older.
const statsInlineDays = 8

// statsInlineCutoff is the first date (YYYY-MM-DD) /stats/ inlines.
func statsInlineCutoff(now time.Time) string {
	return now.AddDate(0, 0, -statsInlineDays).Format("2006-01-02")
}

// confirmedSets drops unconfirmed (pending) sets: a CV detection still
// awaiting the athlete's confirmation is not real performed data, so it must
// not inflate volume, PRs, muscle balance, or any other stat. It reappears
// the moment it's confirmed. Manual prefill rows never reach here (they
// aren't written until committed), so pending is the only case. stats.js
// applies the same filter to sets it fetches from /api/sets.
func confirmedSets(sets []models.Set) []models.Set {
	out := make([]models.Set, 0, len(sets))
	for _, s := range sets {
		if !s.Pending {
			out = append(out, s)
		}
	}
	return out
}
