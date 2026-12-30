package web

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

// gymHandler renders the gym touchscreen page: the workout page laid out for
// a wall-mounted 1920×1080 landscape touch display. It carries exactly the
// workout page's data and partials (templates/workout.html), so index.js and
// voltra.js run unchanged and every logging operation behaves as it does on
// the phone. Only the layout (gym.css) and the kiosk extras (gym.js: on-screen
// number entry, rest timer, progress charts, wake/sleep) differ.
func gymHandler(c *gin.Context) {
	guiData, ok := workoutGuiData(c, "gymHandler")
	if !ok {
		return
	}
	// Compared against /api/wall/stream's build_changed so the kiosk reloads
	// itself onto a newly deployed image.
	guiData.Version = Version
	// The context column's progress charts (gym-charts.js).
	guiData.Charts = true
	c.HTML(http.StatusOK, "gym.html", guiData)
}
