package voice

import (
	"context"
	"log/slog"
	"math"
	"strings"
	"time"

	"github.com/rwlove/PUMP/internal/wyoming"
)

// Audio is 16 kHz mono s16le: 32 bytes per millisecond.
const bytesPerMS = 32

// Capture window after a wake. The pre-roll keeps the first syllable when the
// command follows the wake word without a pause; the window ends at a short
// silence after speech, or at the cap.
const (
	preRollMS   = 300
	endSilentMS = 700
	wakeRetry   = 5 * time.Second
)

var captureCap = 6 * time.Second // a var so tests can shorten it

// Config wires a Session to its services.
type Config struct {
	WakeAddr   string                           // openWakeWord, host:port
	WakeWord   string                           // model name, e.g. "pump"
	Transcribe func(pcm []byte) (string, error) // whisper
	Names      func() []string                  // exercise catalog for add_exercise
}

// Event is one message to the page.
//
//	ready     wake detector connected, listening for the wake word
//	listening wake word heard, capturing the command
//	heard     the transcript (Text)
//	command   a parsed Intent to carry out
//	unknown   nothing actionable in the transcript (Text)
//	error     a service is unavailable (Error); voice keeps retrying
type Event struct {
	Type   string  `json:"type"`
	Text   string  `json:"text,omitempty"`
	Intent *Intent `json:"intent,omitempty"`
	Error  string  `json:"error,omitempty"`
}

type sttResult struct {
	text string
	err  error
	took time.Duration
}

// Run consumes audio frames until frames is closed or ctx ends, emitting
// events. emit is only ever called from Run's goroutine.
func Run(ctx context.Context, cfg Config, frames <-chan []byte, emit func(Event)) {
	var (
		wk        *waker
		retryAt   time.Time
		wakeDown  bool
		preRoll   = make([]byte, 0, preRollMS*bytesPerMS)
		capturing bool
		busy      bool // transcribing; frames are dropped
		buf       []byte
		capStart  time.Time
		spoke     bool
		silentMS  int
		floor     = 300.0 // running noise-floor RMS estimate (speech is 3× it)
		sttDone   = make(chan sttResult, 1)
	)
	var detections <-chan struct{}
	var capTimer <-chan time.Time // the capture cap, even if frames stop coming
	transcribe := func() {
		capturing, busy, capTimer = false, true, nil
		pcm := buf
		go func() {
			t0 := time.Now()
			text, err := cfg.Transcribe(pcm)
			sttDone <- sttResult{strings.TrimSpace(text), err, time.Since(t0)}
		}()
	}
	closeWake := func() {
		if wk != nil {
			wk.close()
			wk, detections = nil, nil
		}
	}
	defer closeWake()

	openWake := func() {
		if wk != nil || time.Now().Before(retryAt) {
			return
		}
		w, err := dialWaker(cfg.WakeAddr, cfg.WakeWord)
		if err != nil {
			retryAt = time.Now().Add(wakeRetry)
			if !wakeDown {
				slog.Warn("voice: wake detector unavailable", slog.String("addr", cfg.WakeAddr), slog.Any("err", err))
				emit(Event{Type: "error", Error: "wake detector unavailable"})
				wakeDown = true
			}
			return
		}
		wk, detections = w, w.detected
		if wakeDown {
			slog.Info("voice: wake detector reconnected")
		}
		wakeDown = false
		emit(Event{Type: "ready"})
	}
	openWake()

	for {
		select {
		case <-ctx.Done():
			return

		case <-detections:
			if capturing || busy {
				continue
			}
			slog.Info("voice: wake")
			closeWake() // a fresh detector stream after each command
			capturing, spoke, silentMS = true, false, 0
			buf = append(make([]byte, 0, int(captureCap/time.Millisecond)*bytesPerMS), preRoll...)
			capStart = time.Now()
			capTimer = time.After(captureCap)
			emit(Event{Type: "listening"})

		case <-capTimer:
			if capturing {
				transcribe()
			}

		case r := <-sttDone:
			busy = false
			if r.err != nil {
				slog.Warn("voice: transcription failed", slog.Any("err", r.err))
				emit(Event{Type: "error", Error: "transcription failed"})
			} else {
				slog.Debug("voice: heard", slog.String("text", r.text), slog.Duration("stt", r.took))
				emit(Event{Type: "heard", Text: r.text})
				var names []string
				if cfg.Names != nil {
					names = cfg.Names()
				}
				in := Parse(r.text, names)
				if in.Kind == KindUnknown {
					slog.Info("voice: not a command", slog.Duration("stt", r.took))
					emit(Event{Type: "unknown", Text: r.text})
				} else {
					slog.Info("voice: command", slog.String("kind", in.Kind), slog.Duration("stt", r.took))
					emit(Event{Type: "command", Intent: &in})
				}
			}
			preRoll = preRoll[:0]
			openWake()

		case fr, ok := <-frames:
			if !ok {
				return
			}
			if busy {
				continue
			}
			level := rms(fr)
			if capturing {
				buf = append(buf, fr...)
				speech := math.Max(floor*3, 500)
				if level > speech {
					spoke, silentMS = true, 0
				} else if spoke {
					silentMS += len(fr) / bytesPerMS
				}
				if (spoke && silentMS >= endSilentMS) || time.Since(capStart) >= captureCap ||
					len(buf) >= int(captureCap/time.Millisecond)*bytesPerMS {
					transcribe()
				}
				continue
			}
			// The floor follows quiet quickly and loud slowly, so the wake
			// phrase itself doesn't raise it above the command that follows.
			if level < floor {
				floor = 0.7*floor + 0.3*level
			} else {
				floor = 0.995*floor + 0.005*level
			}
			preRoll = appendRing(preRoll, fr, preRollMS*bytesPerMS)
			openWake()
			if wk != nil {
				if err := wk.feed(fr); err != nil {
					slog.Warn("voice: wake stream dropped", slog.Any("err", err))
					closeWake()
					retryAt = time.Time{}
				}
			}
		}
	}
}

// appendRing appends fr to ring, keeping only the newest max bytes.
func appendRing(ring, fr []byte, max int) []byte {
	ring = append(ring, fr...)
	if over := len(ring) - max; over > 0 {
		over += over & 1 // stay sample-aligned
		ring = append(ring[:0], ring[over:]...)
	}
	return ring
}

// rms is the root-mean-square of s16le samples.
func rms(pcm []byte) float64 {
	n := len(pcm) / 2
	if n == 0 {
		return 0
	}
	var sum float64
	for i := 0; i+1 < len(pcm); i += 2 {
		v := float64(int16(uint16(pcm[i]) | uint16(pcm[i+1])<<8))
		sum += v * v
	}
	return math.Sqrt(sum / float64(n))
}

// waker is one openWakeWord detection stream.
type waker struct {
	c        *wyoming.Client
	detected chan struct{}
}

func dialWaker(addr, word string) (*waker, error) {
	c, err := wyoming.Dial(addr, 3*time.Second)
	if err != nil {
		return nil, err
	}
	_ = c.SetDeadline(time.Now().Add(3 * time.Second))
	if err := c.Send("detect", map[string]any{"names": []string{word}}, nil); err != nil {
		c.Close()
		return nil, err
	}
	if err := c.Send("audio-start", wyoming.PCM16k, nil); err != nil {
		c.Close()
		return nil, err
	}
	_ = c.SetDeadline(time.Time{})
	w := &waker{c: c, detected: make(chan struct{}, 1)}
	go func() {
		for {
			ev, err := c.Recv()
			if err != nil {
				return
			}
			if ev.Type != "detection" {
				continue
			}
			// The image ships stock models too; only ours counts.
			if name, _ := ev.Data["name"].(string); name != "" && !strings.HasPrefix(name, word) {
				continue
			}
			select {
			case w.detected <- struct{}{}:
			default:
			}
		}
	}()
	return w, nil
}

func (w *waker) feed(fr []byte) error {
	_ = w.c.SetDeadline(time.Now().Add(2 * time.Second))
	return w.c.Send("audio-chunk", wyoming.PCM16k, fr)
}

func (w *waker) close() {
	_ = w.c.SetDeadline(time.Now().Add(500 * time.Millisecond))
	_ = w.c.Send("audio-stop", nil, nil)
	_ = w.c.Close()
}
