package api

import (
	"bufio"
	"net"
	"testing"

	"github.com/rwlove/PUMP/internal/wyoming"
)

// fakeWyoming accepts one connection, reads the ASR exchange, and replies with
// a transcript. It records what the client sent so the test can assert the
// audio was framed and reassembled correctly.
type fakeWyoming struct {
	ln         net.Listener
	transcript string

	gotAudio    []byte
	gotStart    bool
	gotStop     bool
	sawLanguage string
}

func startFakeWyoming(t *testing.T, transcript string) *fakeWyoming {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	f := &fakeWyoming{ln: ln, transcript: transcript}
	go f.serve()
	return f
}

func (f *fakeWyoming) addr() string { return f.ln.Addr().String() }

func (f *fakeWyoming) serve() {
	conn, err := f.ln.Accept()
	if err != nil {
		return
	}
	defer conn.Close()
	r := bufio.NewReader(conn)
	w := bufio.NewWriter(conn)
	for {
		ev, err := wyoming.Read(r)
		if err != nil {
			return
		}
		typ, data, payload := ev.Type, ev.Data, ev.Payload
		switch typ {
		case "transcribe":
			if l, ok := data["language"].(string); ok {
				f.sawLanguage = l
			}
		case "audio-start":
			f.gotStart = true
		case "audio-chunk":
			f.gotAudio = append(f.gotAudio, payload...)
		case "audio-stop":
			f.gotStop = true
			_ = wyoming.Write(w, "transcript",
				map[string]any{"text": f.transcript}, nil)
			return
		}
	}
}

func TestTranscribePCM_RoundTrip(t *testing.T) {
	f := startFakeWyoming(t, "left shoulder tight")

	// Two chunks' worth so the chunking loop actually iterates.
	pcm := make([]byte, 8192+1234)
	for i := range pcm {
		pcm[i] = byte(i)
	}

	text, err := transcribePCM(f.addr(), pcm)
	if err != nil {
		t.Fatalf("transcribePCM: %v", err)
	}
	if text != "left shoulder tight" {
		t.Fatalf("transcript = %q, want %q", text, "left shoulder tight")
	}
	if !f.gotStart || !f.gotStop {
		t.Fatalf("missing audio-start/audio-stop framing: start=%v stop=%v", f.gotStart, f.gotStop)
	}
	if f.sawLanguage != "en" {
		t.Fatalf("language = %q, want en", f.sawLanguage)
	}
	if len(f.gotAudio) != len(pcm) {
		t.Fatalf("server reassembled %d audio bytes, want %d", len(f.gotAudio), len(pcm))
	}
	for i := range pcm {
		if f.gotAudio[i] != pcm[i] {
			t.Fatalf("audio corrupted at byte %d", i)
		}
	}
}

func TestTranscribePCM_DialError(t *testing.T) {
	// Nothing listening on this port → dial fails, surfaced as an error rather
	// than a hang or panic.
	if _, err := transcribePCM("127.0.0.1:1", []byte{0, 1, 2, 3}); err == nil {
		t.Fatal("expected a dial error, got nil")
	}
}
