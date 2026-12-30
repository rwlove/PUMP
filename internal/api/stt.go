package api

import (
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/rwlove/PUMP/internal/wyoming"
)

// Speech-to-text for set-note dictation. The browser captures microphone
// audio, downsamples it to 16 kHz mono 16-bit PCM, and POSTs the raw samples
// here; this handler relays them to the self-hosted faster-whisper service
// over the Wyoming protocol and returns the transcript. Nothing leaves the
// network — the point of doing it here rather than in the browser's cloud
// Web Speech API.
//
// whisperAddr is the host:port of the Wyoming ASR service. Empty disables the
// endpoint (returns 503) so a deployment without whisper degrades cleanly
// rather than hanging on a dial that will never connect.
var whisperAddr string

const (
	// 16 kHz * 2 bytes * 1 channel * 60 s ≈ 1.9 MB. A set note is a short
	// phrase; this caps a runaway or malicious upload well above any real
	// dictation.
	maxSTTBytes = 2 * 1024 * 1024
	// Whisper audio format. Fixed here and mirrored by the client capture —
	// the Wyoming header must describe the samples exactly or transcription
	// silently garbles.
	sttRate     = 16000
	sttWidth    = 2
	sttChannels = 1
)

// postSTT accepts raw 16 kHz mono s16le PCM and returns {"text": …}.
func postSTT(c *gin.Context) {
	if whisperAddr == "" {
		c.JSON(http.StatusServiceUnavailable,
			gin.H{"error": "speech-to-text is not configured"})
		return
	}

	pcm, err := io.ReadAll(io.LimitReader(c.Request.Body, maxSTTBytes+1))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "could not read audio"})
		return
	}
	if len(pcm) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "no audio"})
		return
	}
	if len(pcm) > maxSTTBytes {
		c.JSON(http.StatusRequestEntityTooLarge,
			gin.H{"error": "audio too long"})
		return
	}

	text, err := transcribePCM(whisperAddr, pcm)
	if err != nil {
		slog.Warn("stt: transcription failed",
			slog.String("addr", whisperAddr), slog.Any("err", err))
		c.JSON(http.StatusBadGateway,
			gin.H{"error": "transcription failed"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"text": text})
}

// transcribePCM speaks the minimal Wyoming ASR exchange against addr and
// returns the first transcript. The connection is one-shot: dial, stream the
// audio, read until the transcript, close.
func transcribePCM(addr string, pcm []byte) (string, error) {
	c, err := wyoming.Dial(addr, 5*time.Second)
	if err != nil {
		return "", err
	}
	defer c.Close()
	// A whole run — send audio, wait for the model — must finish inside this.
	// large-v3-turbo on a short clip is well under this; the deadline is a
	// backstop against a wedged service holding the request open.
	_ = c.SetDeadline(time.Now().Add(30 * time.Second))

	audioFmt := map[string]any{"rate": sttRate, "width": sttWidth, "channels": sttChannels}

	if err := c.Send("transcribe", map[string]any{"language": "en"}, nil); err != nil {
		return "", err
	}
	if err := c.Send("audio-start", audioFmt, nil); err != nil {
		return "", err
	}
	// Chunk the PCM. Wyoming carries each chunk as a binary payload behind a
	// JSON header; the size is arbitrary, 8 KiB keeps headers cheap.
	const chunk = 8192
	for i := 0; i < len(pcm); i += chunk {
		end := i + chunk
		if end > len(pcm) {
			end = len(pcm)
		}
		if err := c.Send("audio-chunk", audioFmt, pcm[i:end]); err != nil {
			return "", err
		}
	}
	if err := c.Send("audio-stop", nil, nil); err != nil {
		return "", err
	}

	// Read events until the transcript arrives. faster-whisper emits exactly
	// one "transcript" after "audio-stop"; anything else (info, etc.) is
	// skipped.
	for {
		ev, err := c.Recv()
		if err != nil {
			return "", err
		}
		if ev.Type == "transcript" {
			text, _ := ev.Data["text"].(string)
			return text, nil
		}
	}
}
