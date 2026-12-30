package api

import (
	"bufio"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"

	"github.com/rwlove/PUMP/internal/models"
	"github.com/rwlove/PUMP/internal/voice"
	"github.com/rwlove/PUMP/internal/wyoming"
)

// setVoiceEnv points the voice handlers at test services for one test.
func setVoiceEnv(t *testing.T, wake, whisper, tts string) {
	t.Helper()
	pw, pk, pt, pv, pword := whisperAddr, wakeAddr, ttsAddr, ttsVoice, wakeWord
	t.Cleanup(func() { whisperAddr, wakeAddr, ttsAddr, ttsVoice, wakeWord = pw, pk, pt, pv, pword })
	whisperAddr, wakeAddr, ttsAddr, ttsVoice, wakeWord = whisper, wake, tts, "af_sky", "pump"
	ttsCache = voice.NewCache(64)
}

func voiceRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/api/voice/config", getVoiceConfig)
	r.GET("/api/voice", getVoice)
	r.GET("/api/voice/say", getVoiceSay)
	return r
}

// startDetectOnce is a one-shot openWakeWord: it detects "pump" after three
// audio chunks on its first connection and stays silent on later ones.
func startDetectOnce(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for n := 0; ; n++ {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn, first bool) {
				defer conn.Close()
				r, w := bufio.NewReader(conn), bufio.NewWriter(conn)
				chunks := 0
				for {
					ev, err := wyoming.Read(r)
					if err != nil {
						return
					}
					if ev.Type == "audio-chunk" {
						if chunks++; first && chunks == 3 {
							_ = wyoming.Write(w, "detection", map[string]any{"name": "pump"}, nil)
						}
					}
				}
			}(conn, n == 0)
		}
	}()
	return ln.Addr().String()
}

func TestVoiceConfigAndDisabled(t *testing.T) {
	setVoiceEnv(t, "", "", "")
	r := voiceRouter()

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/voice/config", nil))
	if !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatalf("config = %s, want enabled false", w.Body)
	}
	for _, u := range []string{"/api/voice", "/api/voice/say?text=hi"} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, u, nil))
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s = %d, want 503 when unconfigured", u, w.Code)
		}
	}
}

func TestVoiceWebSocketEndToEnd(t *testing.T) {
	whisper := startFakeWyoming(t, "pump, add bench press")
	setVoiceEnv(t, startDetectOnce(t), whisper.addr(), "")
	prev := dataStore
	t.Cleanup(func() { dataStore = prev })
	dataStore = &gymStore{gateStore: &gateStore{}, exs: []models.Exercise{{ID: 1, Name: "Bench Press"}, {ID: 2, Name: "Squat"}}}

	srv := httptest.NewServer(voiceRouter())
	defer srv.Close()
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/api/voice", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer ws.Close()

	events := make(chan voice.Event, 16)
	go func() {
		for {
			var e voice.Event
			if err := ws.ReadJSON(&e); err != nil {
				close(events)
				return
			}
			events <- e
		}
	}()
	// Stream audio the way the page does until the command comes back:
	// quiet, then a loud phrase, then silence to end the capture.
	quiet, loud := make([]byte, 2560), make([]byte, 2560)
	for i := 0; i < len(loud); i += 2 {
		loud[i+1] = 0x30 // ≈12k amplitude
	}
	sent := 0
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	deadline := time.After(5 * time.Second)
	var seen []string
	for {
		select {
		case e, ok := <-events:
			if !ok {
				t.Fatalf("socket closed; events so far %v", seen)
			}
			seen = append(seen, e.Type)
			if e.Type == "command" {
				if e.Intent.Kind != voice.KindAddExercise || e.Intent.Candidates[0].Name != "Bench Press" || !e.Intent.Sure {
					b, _ := json.Marshal(e.Intent)
					t.Fatalf("intent = %s", b)
				}
				want := "ready listening heard command"
				if strings.Join(seen, " ") != want {
					t.Fatalf("events = %v, want %s", seen, want)
				}
				return
			}
		case <-tick.C:
			fr := quiet
			if sent >= 4 && sent < 12 {
				fr = loud
			}
			sent++
			if err := ws.WriteMessage(websocket.BinaryMessage, fr); err != nil {
				t.Fatalf("write: %v", err)
			}
		case <-deadline:
			t.Fatalf("no command; events %v", seen)
		}
	}
}

func TestVoiceSay(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	calls := 0
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			calls++
			r, w := bufio.NewReader(conn), bufio.NewWriter(conn)
			if ev, err := wyoming.Read(r); err == nil && ev.Type == "synthesize" {
				f := map[string]any{"rate": 24000, "width": 2, "channels": 1}
				_ = wyoming.Write(w, "audio-start", f, nil)
				_ = wyoming.Write(w, "audio-chunk", f, make([]byte, 480))
				_ = wyoming.Write(w, "audio-stop", nil, nil)
			}
			conn.Close()
		}
	}()
	setVoiceEnv(t, "", "", ln.Addr().String())
	r := voiceRouter()

	for n := 0; n < 2; n++ {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/voice/say?text=Resting+ninety", nil))
		if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "audio/wav" || !strings.HasPrefix(w.Body.String(), "RIFF") {
			t.Fatalf("say = %d %q", w.Code, w.Header().Get("Content-Type"))
		}
	}
	if calls != 1 {
		t.Fatalf("TTS called %d times, want 1 (second reply from cache)", calls)
	}

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/voice/say?text="+strings.Repeat("a", 121), nil))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("over-long text = %d, want 400", w.Code)
	}
}
