package web

import (
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/conf"
	"github.com/rwlove/PUMP/internal/models"
)

func configHandler(c *gin.Context) {
	var guiData models.GuiData

	guiData.Config = conf.Get()
	guiData.Version = Version

	// The muscle-catalog editor moved to Library › Manage groups, so this
	// page only needs the config itself.
	c.HTML(http.StatusOK, "config.html", guiData)
}

func saveConfigHandler(c *gin.Context) {
	prev := conf.Get()
	cfg := prev
	cfg.Color = c.PostForm("color")
	cfg.PageStep, _ = strconv.Atoi(c.PostForm("pagestep"))
	cfg.DisplayDays, _ = strconv.Atoi(c.PostForm("displaydays"))
	cfg.AutoFill = c.PostForm("autofill") == "on"
	cfg.CVAutoLog = c.PostForm("cvautolog") == "on"
	cfg = conf.Normalize(cfg)
	conf.Set(cfg)

	// Persist so the change survives a pod restart. If that fails the
	// in-memory change is rolled back, so what this process serves (theme,
	// page size, camera logging) always matches what's stored and what the
	// page reports: nothing is half-applied until the next restart.
	if err := dataStore.SaveAppConfig(c.Request.Context(), cfg); err != nil {
		slog.Error("saveConfigHandler: SaveAppConfig failed; change rolled back",
			slog.Any("error", err))
		conf.Set(prev)
		if wantsJSON(c) {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "PUMP couldn't store the change, so it was undone; retry in a moment."})
			return
		}
		c.Redirect(http.StatusFound, "/config")
		return
	}

	// The Settings page autosaves each change with fetch and asks for JSON:
	// answer with the normalized values, so the page shows what was actually
	// stored (e.g. a clamped page size). A plain form post (no JavaScript)
	// keeps the redirect back to the page.
	if wantsJSON(c) {
		c.JSON(http.StatusOK, gin.H{
			"color":       cfg.Color,
			"pagestep":    cfg.PageStep,
			"displaydays": cfg.DisplayDays,
			"autofill":    cfg.AutoFill,
			"cvautolog":   cfg.CVAutoLog,
		})
		return
	}
	c.Redirect(http.StatusFound, "/config")
}

// wantsJSON reports whether the request asked for a JSON reply (the Settings
// page's fetch autosave) rather than the form post's redirect.
func wantsJSON(c *gin.Context) bool {
	return strings.Contains(c.GetHeader("Accept"), "application/json")
}
