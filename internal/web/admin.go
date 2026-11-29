package web

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/conf"
	"github.com/rwlove/PUMP/internal/models"
)

// adminHandler renders the CV tuning + debugging admin panel inside the
// shared app shell (navbar + theme), so it reads as part of the app on a
// phone, the gym tablet, or a desktop browser. All the live data
// it shows comes from pump-cv via PUMP_CV_URL; if pump-cv is down the
// page degrades gracefully (each tab shows its own "unavailable" state).
func adminHandler(c *gin.Context) {
	var guiData models.GuiData
	guiData.Config = conf.Get()
	guiData.Version = Version
	c.HTML(http.StatusOK, "admin.html", guiData)
}
