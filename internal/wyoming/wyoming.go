// Package wyoming speaks the small subset of the Wyoming protocol PUMP uses
// against the self-hosted voice services: faster-whisper (speech-to-text),
// openWakeWord (wake word) and Kokoro (text-to-speech).
//
// An event is one JSON header line — {"type", "data", "data_length",
// "payload_length"} — followed by an optional length-prefixed JSON data blob
// and an optional binary payload (audio).
package wyoming

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"time"
)

// Caps on lengths read off the wire. The services are trusted, but a buggy
// one returning a huge length would OOM this memory-limited pod in a single
// make. A TTS audio chunk is well under a second of audio (~48 KB at 24 kHz).
const (
	maxDataLen    = 1 << 20
	maxPayloadLen = 4 << 20
)

// PCM16k is the audio format PUMP captures and sends: 16 kHz mono s16le. The
// header must describe the samples exactly or the service silently garbles.
var PCM16k = map[string]any{"rate": 16000, "width": 2, "channels": 1}

// Event is one decoded Wyoming event.
type Event struct {
	Type    string
	Data    map[string]any
	Payload []byte
}

// Write frames one event: a JSON header line, then the optional binary
// payload. data is embedded inline in the header (readers accept both inline
// data and the length-prefixed form; inline is simpler to emit).
func Write(w *bufio.Writer, typ string, data map[string]any, payload []byte) error {
	header := map[string]any{"type": typ}
	if data != nil {
		header["data"] = data
	}
	if payload != nil {
		header["payload_length"] = len(payload)
	}
	b, err := json.Marshal(header)
	if err != nil {
		return err
	}
	if _, err := w.Write(append(b, '\n')); err != nil {
		return err
	}
	if payload != nil {
		if _, err := w.Write(payload); err != nil {
			return err
		}
	}
	return w.Flush()
}

// Read reads one event. A data_length blob overrides inline data; both length
// blocks are always consumed so the stream stays framed for the next event.
func Read(r *bufio.Reader) (Event, error) {
	line, err := r.ReadBytes('\n')
	if err != nil {
		return Event{}, err
	}
	var header map[string]any
	if err := json.Unmarshal(line, &header); err != nil {
		return Event{}, err
	}
	ev := Event{}
	ev.Type, _ = header["type"].(string)
	ev.Data, _ = header["data"].(map[string]any)

	if dl, ok := header["data_length"].(float64); ok {
		if dl < 0 || dl > maxDataLen {
			return Event{}, fmt.Errorf("wyoming: data_length %.0f out of range", dl)
		}
		buf := make([]byte, int(dl))
		if _, err := io.ReadFull(r, buf); err != nil {
			return Event{}, err
		}
		_ = json.Unmarshal(buf, &ev.Data)
	}
	if pl, ok := header["payload_length"].(float64); ok {
		if pl < 0 || pl > maxPayloadLen {
			return Event{}, fmt.Errorf("wyoming: payload_length %.0f out of range", pl)
		}
		ev.Payload = make([]byte, int(pl))
		if _, err := io.ReadFull(r, ev.Payload); err != nil {
			return Event{}, err
		}
	}
	return ev, nil
}

// Client is one TCP connection to a Wyoming service. It is not safe for
// concurrent Sends, nor for concurrent Recvs; one sender goroutine and one
// receiver goroutine is fine.
type Client struct {
	conn net.Conn
	r    *bufio.Reader
	w    *bufio.Writer
}

// Dial connects to addr (host:port).
func Dial(addr string, timeout time.Duration) (*Client, error) {
	conn, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return nil, err
	}
	return &Client{conn: conn, r: bufio.NewReader(conn), w: bufio.NewWriter(conn)}, nil
}

// Send writes one event.
func (c *Client) Send(typ string, data map[string]any, payload []byte) error {
	return Write(c.w, typ, data, payload)
}

// Recv reads one event.
func (c *Client) Recv() (Event, error) { return Read(c.r) }

// SetDeadline bounds every Send and Recv that follows.
func (c *Client) SetDeadline(t time.Time) error { return c.conn.SetDeadline(t) }

// Close closes the connection; a blocked Recv returns an error.
func (c *Client) Close() error { return c.conn.Close() }
