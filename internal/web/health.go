package web

import (
	"net/http"
	"sort"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/conf"
	"github.com/rwlove/PUMP/internal/models"
)

// trainingWeeks is how many Monday-start weeks the Health page's training
// sparkline covers, the current (partial) week included.
const trainingWeeks = 12

// trainingDay is one calendar day's set count.
type trainingDay struct {
	Date string `json:"Date"` // YYYY-MM-DD
	Sets int    `json:"Sets"`
}

// trainingWeek is one Monday-start week's set count.
type trainingWeek struct {
	Start string `json:"Start"` // the week's Monday, YYYY-MM-DD
	Sets  int    `json:"Sets"`
}

// trainingSummary is everything the Health page's two training tiles need,
// computed server-side so the page no longer inlines the whole set history.
type trainingSummary struct {
	// Last7 is the 7 calendar days ending today, oldest first.
	Last7 []trainingDay `json:"Last7"`
	// WeekSets / TrainedDays total Last7.
	WeekSets    int `json:"WeekSets"`
	TrainedDays int `json:"TrainedDays"`
	// PrevTrainedDays counts training days in the 28 days before Last7
	// (days 7-34 back), the "avg N/wk before" baseline.
	PrevTrainedDays int `json:"PrevTrainedDays"`
	// Weekly is the last trainingWeeks Monday-start weeks, oldest first,
	// with empty weeks kept as zeros so a gap shows on the line.
	Weekly []trainingWeek `json:"Weekly"`
}

// healthPage is the Health template's data: the shared GuiData plus the
// training summary (embedding keeps .Config, .Health etc. addressable).
type healthPage struct {
	models.GuiData
	Training trainingSummary
}

// mondayOf returns the Monday that starts d's week (d at local midnight).
func mondayOf(d time.Time) time.Time {
	off := (int(d.Weekday()) + 6) % 7 // Monday=0 … Sunday=6
	return d.AddDate(0, 0, -off)
}

// trainingCutoff is the oldest date summarizeTraining looks at for today: the
// earlier of the weekly window's first Monday and the 35-day frequency window.
func trainingCutoff(today time.Time) string {
	weeks := mondayOf(today).AddDate(0, 0, -7*(trainingWeeks-1))
	days := today.AddDate(0, 0, -34)
	if days.Before(weeks) {
		return days.Format("2006-01-02")
	}
	return weeks.Format("2006-01-02")
}

// summarizeTraining buckets sets by calendar day relative to today (a date at
// local midnight). Days are compared as YYYY-MM-DD strings, so no timezone
// conversion can shift a set into the neighbouring day or week.
func summarizeTraining(sets []models.Set, today time.Time) trainingSummary {
	today = time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, today.Location())
	byDay := make(map[string]int)
	for _, s := range sets {
		byDay[s.Date]++
	}
	day := func(back int) string { return today.AddDate(0, 0, -back).Format("2006-01-02") }

	var out trainingSummary
	out.Last7 = make([]trainingDay, 0, 7)
	for i := 6; i >= 0; i-- {
		d := day(i)
		n := byDay[d]
		out.Last7 = append(out.Last7, trainingDay{Date: d, Sets: n})
		out.WeekSets += n
		if n > 0 {
			out.TrainedDays++
		}
	}
	for i := 7; i < 35; i++ {
		if byDay[day(i)] > 0 {
			out.PrevTrainedDays++
		}
	}

	first := mondayOf(today).AddDate(0, 0, -7*(trainingWeeks-1))
	out.Weekly = make([]trainingWeek, trainingWeeks)
	for w := range out.Weekly {
		start := first.AddDate(0, 0, 7*w)
		n := 0
		for k := 0; k < 7; k++ {
			n += byDay[start.AddDate(0, 0, k).Format("2006-01-02")]
		}
		out.Weekly[w] = trainingWeek{Start: start.Format("2006-01-02"), Sets: n}
	}
	return out
}

// healthHandler renders the Overall Health dashboard — a one-page view that
// pulls from every source PUMP tracks: body weight, strength training, and
// wearable metrics (steps / heart rate / sleep / cardio from Health Connect).
// Each tile deep-links into the matching Stats tab.
func healthHandler(c *gin.Context) {
	now := time.Now()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	// Only the window the training tiles summarize is loaded; the summary,
	// not the sets, goes to the page.
	sets, ok := selectSetsSinceOr500(c, "healthHandler", trainingCutoff(today))
	if !ok {
		return
	}
	weights, ok := selectWeightsOr500(c, "healthHandler")
	if !ok {
		return
	}

	sort.Slice(weights, func(i, j int) bool { return weights[i].Date < weights[j].Date })

	var page healthPage
	page.Config = conf.Get()
	page.Charts = true
	page.ExData.Weight = weights
	page.ServerDate = today.Format("2006-01-02")
	page.Health = loadHealthStats(c.Request.Context())
	page.Training = summarizeTraining(sets, today)

	c.HTML(http.StatusOK, "health.html", page)
}
