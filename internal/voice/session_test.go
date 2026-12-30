package voice

import (
	"bufio"
	"context"
	"encoding/binary"
	"math"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/rwlove/PUMP/internal/wyoming"
)

// fakeWake is an openWakeWord stand-in: on its first connection it reports a
// detection after `after` audio chunks; later connections never detect.
type fakeWake struct {
	ln    net.Listener
	after int
	name  string

	mu    sync.Mutex
	conns int
	names []any
}

func startFakeWake(t *testing.T, after int, name string) *fakeWake {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeWake{ln: ln, after: after, name: name}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			f.mu.Lock()
			f.conns++
			first := f.conns == 1
			f.mu.Unlock()
			go f.serve(conn, first)
		}
	}()
	return f
}

func (f *fakeWake) serve(conn net.Conn, first bool) {
	defer conn.Close()
	r, w := bufio.NewReader(conn), bufio.NewWriter(conn)
	chunks := 0
	for {
		ev, err := wyoming.Read(r)
		if err != nil {
			return
		}
		switch ev.Type {
		case "detect":
			f.mu.Lock()
			f.names, _ = ev.Data["names"].([]any)
			f.mu.Unlock()
		case "audio-chunk":
			chunks++
			if first && chunks == f.after {
				_ = wyoming.Write(w, "detection", map[string]any{"name": f.name, "timestamp": 0}, nil)
			}
		}
	}
}

func (f *fakeWake) connCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.conns
}

// frame is 80 ms of audio: a 440 Hz tone at amp, or silence at 0.
func frame(amp float64) []byte {
	b := make([]byte, 80*bytesPerMS)
	for i := 0; i < len(b)/2; i++ {
		v := int16(amp * math.Sin(2*math.Pi*440*float64(i)/16000))
		binary.LittleEndian.PutUint16(b[2*i:], uint16(v))
	}
	return b
}

func TestSessionWakeListenCommand(t *testing.T) {
	wake := startFakeWake(t, 10, "pump")
	var gotPCM []byte
	cfg := Config{
		WakeAddr: wake.ln.Addr().String(),
		WakeWord: "pump",
		Transcribe: func(pcm []byte) (string, error) {
			gotPCM = pcm
			return " Pump, 135 for 8. ", nil
		},
		Names: func() []string { return catalog },
	}
	frames := make(chan []byte)
	events := make(chan Event, 16)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go Run(ctx, cfg, frames, func(e Event) { events <- e })

	next := func() Event {
		select {
		case e := <-events:
			return e
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for an event")
			return Event{}
		}
	}
	if e := next(); e.Type != "ready" {
		t.Fatalf("first event = %q, want ready", e.Type)
	}

	// Idle background until the fake detects, then a spoken command, then
	// enough silence to end the capture.
	for i := 0; i < 10; i++ {
		frames <- frame(50)
	}
	if e := next(); e.Type != "listening" {
		t.Fatalf("event = %q, want listening", e.Type)
	}
	for i := 0; i < 15; i++ {
		frames <- frame(8000)
	}
	for i := 0; i < 10; i++ {
		frames <- frame(50)
	}

	if e := next(); e.Type != "heard" || e.Text != "Pump, 135 for 8." {
		t.Fatalf("event = %+v, want heard", e)
	}
	e := next()
	if e.Type != "command" || e.Intent == nil || sig(*e.Intent) != "log_set w=135 r=8" {
		t.Fatalf("event = %+v, want the log_set command", e)
	}
	if e := next(); e.Type != "ready" {
		t.Fatalf("event = %q, want ready (a fresh wake stream)", e.Type)
	}

	// Pre-roll (≤300 ms) + 15 speech frames + silence up to the 700 ms end.
	wantMin := 15 * 80 * bytesPerMS
	wantMax := (300 + 15*80 + 10*80) * bytesPerMS
	if len(gotPCM) < wantMin || len(gotPCM) > wantMax {
		t.Fatalf("transcribed %d bytes, want %d–%d", len(gotPCM), wantMin, wantMax)
	}
	// The dial can return before the fake's Accept loop counts it.
	for t0 := time.Now(); wake.connCount() < 2 && time.Since(t0) < time.Second; {
		time.Sleep(5 * time.Millisecond)
	}
	if wake.connCount() != 2 {
		t.Fatalf("wake connections = %d, want 2 (reopened after the command)", wake.connCount())
	}
	wake.mu.Lock()
	names := wake.names
	wake.mu.Unlock()
	if len(names) != 1 || names[0] != "pump" {
		t.Fatalf("detect names = %v, want [pump]", names)
	}
}

func TestSessionIgnoresOtherWakeWords(t *testing.T) {
	wake := startFakeWake(t, 3, "alexa")
	cfg := Config{WakeAddr: wake.ln.Addr().String(), WakeWord: "pump",
		Transcribe: func([]byte) (string, error) { t.Fatal("must not transcribe"); return "", nil }}
	frames := make(chan []byte)
	events := make(chan Event, 16)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go Run(ctx, cfg, frames, func(e Event) { events <- e })
	if e := <-events; e.Type != "ready" {
		t.Fatalf("first event = %q", e.Type)
	}
	for i := 0; i < 10; i++ {
		frames <- frame(50)
	}
	select {
	case e := <-events:
		t.Fatalf("unexpected event %+v", e)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestSessionWakeUnavailable(t *testing.T) {
	cfg := Config{WakeAddr: "127.0.0.1:1", WakeWord: "pump"}
	frames := make(chan []byte)
	events := make(chan Event, 4)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { Run(ctx, cfg, frames, func(e Event) { events <- e }); close(done) }()
	if e := <-events; e.Type != "error" {
		t.Fatalf("event = %+v, want error", e)
	}
	// Frames still flow (and are dropped) without a detector; one error only.
	for i := 0; i < 5; i++ {
		frames <- frame(50)
	}
	cancel()
	<-done
	if len(events) != 0 {
		t.Fatalf("want a single error event, got %d more", len(events))
	}
}

// fakeTTS replies to synthesize with a format header and two audio chunks.
func startFakeTTS(t *testing.T) (string, *[]map[string]any) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	var got []map[string]any
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			r, w := bufio.NewReader(conn), bufio.NewWriter(conn)
			ev, err := wyoming.Read(r)
			if err == nil && ev.Type == "synthesize" {
				got = append(got, ev.Data)
				f := map[string]any{"rate": 24000, "width": 2, "channels": 1}
				_ = wyoming.Write(w, "audio-start", f, nil)
				_ = wyoming.Write(w, "audio-chunk", f, make([]byte, 4800))
				_ = wyoming.Write(w, "audio-chunk", f, make([]byte, 4800))
				_ = wyoming.Write(w, "audio-stop", nil, nil)
			}
			conn.Close()
		}
	}()
	return ln.Addr().String(), &got
}

func TestSynthesize(t *testing.T) {
	addr, got := startFakeTTS(t)
	b, err := Synthesize(addr, "af_sky", "Resting ninety")
	if err != nil {
		t.Fatal(err)
	}
	if string(b[:4]) != "RIFF" || string(b[8:12]) != "WAVE" || len(b) != 44+9600 {
		t.Fatalf("not a 9600-byte WAV: len %d", len(b))
	}
	if r := binary.LittleEndian.Uint32(b[24:]); r != 24000 {
		t.Fatalf("sample rate %d, want 24000", r)
	}
	req := (*got)[0]
	if req["text"] != "Resting ninety" || req["voice"].(map[string]any)["name"] != "af_sky" {
		t.Fatalf("synthesize data = %v", req)
	}
}

func TestCacheEvicts(t *testing.T) {
	c := NewCache(2)
	c.Put("a", []byte("1"))
	c.Put("b", []byte("2"))
	c.Get("a")
	c.Put("c", []byte("3"))
	if _, ok := c.Get("b"); ok {
		t.Fatal("b should be evicted (least recently used)")
	}
	if _, ok := c.Get("a"); !ok {
		t.Fatal("a was used recently and should stay")
	}
}

// The cap ends a capture even when the page stops sending audio mid-command
// (it used to be checked only as frames arrived).
func TestSessionCapFiresWithoutFrames(t *testing.T) {
	prev := captureCap
	captureCap = 300 * time.Millisecond
	t.Cleanup(func() { captureCap = prev })

	wake := startFakeWake(t, 3, "pump")
	cfg := Config{WakeAddr: wake.ln.Addr().String(), WakeWord: "pump",
		Transcribe: func([]byte) (string, error) { return "rest ninety", nil }}
	frames := make(chan []byte)
	events := make(chan Event, 16)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go Run(ctx, cfg, frames, func(e Event) { events <- e })
	<-events // ready
	for i := 0; i < 3; i++ {
		frames <- frame(50)
	}
	if e := <-events; e.Type != "listening" {
		t.Fatalf("event = %q, want listening", e.Type)
	}
	frames <- frame(8000) // speech starts, then the stream goes quiet
	select {
	case e := <-events:
		if e.Type != "heard" {
			t.Fatalf("event = %q, want heard", e.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("capture never ended without frames")
	}
}
