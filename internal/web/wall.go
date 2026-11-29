package web

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/conf"
	"github.com/rwlove/PUMP/internal/models"
)

// wallHandler renders the kiosk-mode wall view. Now uses the standard
// header so the AI page is consistent with the rest of the app's nav;
// the kiosk layout renders below the navbar.
//
// It also carries the training queue (and the day→completion bindings) so
// the kiosk can show a "Next up" panel for today's planned session. Both
// soft-degrade to nil, which simply hides the panel.
func wallHandler(c *gin.Context) {
	var guiData models.GuiData
	guiData.Config = conf.Get()
	guiData.Version = Version
	// The kiosk installs as its own app (wall-manifest.json: /wall/ start
	// URL and scope), not as the main PUMP app.
	guiData.Manifest = "/fs/public/wall-manifest.json"
	guiData.Queue = currentQueue(c, "wallHandler")
	guiData.Completions = currentCompletions(c, "wallHandler")
	c.HTML(http.StatusOK, "wall.html", guiData)
}
