package api

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"

	"github.com/rwlove/PUMP/internal/voice"
)

// Voice commands for the /gym/ kiosk. The page streams microphone audio over
// a WebSocket; PUMP runs wake-word detection (openWakeWord), transcribes the
// command (the same whisper as /api/stt) and parses it into an Intent the
// page carries out. Spoken replies come from Kokoro via /api/voice/say. All
// three services are in-cluster; audio is never stored.
//
// Voice is best-effort: with any service unset or down the page shows the
// mic as unavailable and taps work as always.
var (
	wakeAddr string // WYOMING_WAKE_ADDR; empty disables voice commands
	wakeWord string // VOICE_WAKE_WORD
	ttsAddr  string // WYOMING_TTS_ADDR; empty disables spoken replies
	ttsVoice string // WYOMING_TTS_VOICE

	ttsCache = voice.NewCache(64)

	// One kiosk: a new voice connection replaces the previous one.
	voiceMu     sync.Mutex
	voiceCancel context.CancelFunc
)

const maxSayRunes = 120

var voiceUpgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
	// nil CheckOrigin: same-origin only (Origin host must equal Host).
}

func voiceEnabled() bool { return wakeAddr != "" && whisperAddr != "" }

// getVoiceConfig tells the page whether to show the mic at all.
func getVoiceConfig(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{
		"enabled": voiceEnabled(),
		"tts":     ttsAddr != "",
		"word":    wakeWord,
	})
}

// getVoice is the WebSocket: binary 16 kHz s16le frames in, JSON events out.
func getVoice(c *gin.Context) {
	if !voiceEnabled() {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "voice commands are not configured"})
		return
	}
	conn, err := voiceUpgrader.Upgrade(c.Writer, c.Request, nil)
	if err != nil {
		return // Upgrade already wrote the error response
	}
	defer conn.Close()
	conn.SetReadLimit(64 << 10)

	ctx, cancel := context.WithCancel(c.Request.Context())
	voiceMu.Lock()
	if voiceCancel != nil {
		voiceCancel()
	}
	voiceCancel = cancel
	voiceMu.Unlock()
	defer func() {
		cancel()
		voiceMu.Lock()
		voiceCancel = nil
		voiceMu.Unlock()
	}()

	frames := make(chan []byte, 32)
	go func() {
		defer close(frames)
		defer cancel()
		for {
			typ, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if typ != websocket.BinaryMessage {
				continue
			}
			select {
			case frames <- msg:
			default: // a stalled detector must not back up the socket
			}
		}
	}()

	slog.Info("voice: kiosk connected")
	cfg := voice.Config{
		WakeAddr:   wakeAddr,
		WakeWord:   wakeWord,
		Transcribe: func(pcm []byte) (string, error) { return transcribePCM(whisperAddr, pcm) },
		Names:      exerciseNames,
	}
	voice.Run(ctx, cfg, frames, func(e voice.Event) {
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if err := conn.WriteJSON(e); err != nil {
			cancel()
		}
	})
	_ = conn.WriteControl(websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
	slog.Info("voice: kiosk disconnected")
}

func exerciseNames() []string {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	exs, err := dataStore.SelectEx(ctx)
	if err != nil {
		slog.Warn("voice: catalog read failed", slog.Any("err", err))
		return nil
	}
	names := make([]string, 0, len(exs))
	for _, e := range exs {
		names = append(names, e.Name)
	}
	return names
}

// getVoiceSay speaks a short reply: GET /api/voice/say?text=… → audio/wav.
func getVoiceSay(c *gin.Context) {
	if ttsAddr == "" {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "spoken replies are not configured"})
		return
	}
	text := strings.Join(strings.Fields(c.Query("text")), " ")
	if text == "" || utf8.RuneCountInString(text) > maxSayRunes {
		c.JSON(http.StatusBadRequest, gin.H{"error": "text must be 1–120 characters"})
		return
	}
	wav, ok := ttsCache.Get(text)
	if !ok {
		var err error
		if wav, err = voice.Synthesize(ttsAddr, ttsVoice, text); err != nil {
			slog.Warn("voice: tts failed", slog.String("addr", ttsAddr), slog.Any("err", err))
			c.JSON(http.StatusBadGateway, gin.H{"error": "speech synthesis failed"})
			return
		}
		ttsCache.Put(text, wav)
	}
	c.Header("Cache-Control", "private, max-age=86400")
	c.Data(http.StatusOK, "audio/wav", wav)
}
