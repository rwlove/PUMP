package voice

import (
	"bytes"
	"container/list"
	"encoding/binary"
	"errors"
	"sync"
	"time"

	"github.com/rwlove/PUMP/internal/wyoming"
)

// Synthesize asks a Wyoming TTS service (Kokoro) to speak text and returns a
// WAV file. voiceName may be empty for the service default.
func Synthesize(addr, voiceName, text string) ([]byte, error) {
	c, err := wyoming.Dial(addr, 3*time.Second)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(15 * time.Second))

	data := map[string]any{"text": text}
	if voiceName != "" {
		data["voice"] = map[string]any{"name": voiceName}
	}
	if err := c.Send("synthesize", data, nil); err != nil {
		return nil, err
	}

	rate, width, channels := 0, 0, 0
	format := func(d map[string]any) {
		if rate == 0 {
			rate, width, channels = intOf(d["rate"]), intOf(d["width"]), intOf(d["channels"])
		}
	}
	var pcm bytes.Buffer
	for {
		ev, err := c.Recv()
		if err != nil {
			return nil, err
		}
		switch ev.Type {
		case "audio-start":
			format(ev.Data)
		case "audio-chunk":
			format(ev.Data)
			pcm.Write(ev.Payload)
			if pcm.Len() > 8<<20 {
				return nil, errors.New("tts: reply too long")
			}
		case "audio-stop":
			if rate == 0 || width == 0 || channels == 0 || pcm.Len() == 0 {
				return nil, errors.New("tts: no audio")
			}
			return wav(pcm.Bytes(), rate, width, channels), nil
		case "error":
			msg, _ := ev.Data["text"].(string)
			return nil, errors.New("tts: " + msg)
		}
	}
}

func intOf(v any) int {
	f, _ := v.(float64)
	return int(f)
}

// wav wraps raw PCM in a canonical 44-byte RIFF header.
func wav(pcm []byte, rate, width, channels int) []byte {
	var b bytes.Buffer
	b.Grow(44 + len(pcm))
	w := func(v any) { _ = binary.Write(&b, binary.LittleEndian, v) }
	b.WriteString("RIFF")
	w(uint32(36 + len(pcm)))
	b.WriteString("WAVEfmt ")
	w(uint32(16))
	w(uint16(1)) // PCM
	w(uint16(channels))
	w(uint32(rate))
	w(uint32(rate * width * channels))
	w(uint16(width * channels))
	w(uint16(width * 8))
	b.WriteString("data")
	w(uint32(len(pcm)))
	b.Write(pcm)
	return b.Bytes()
}

// Cache is a small LRU of synthesized phrases. The kiosk repeats the same few
// replies ("Resting ninety"), so most never reach the TTS service twice.
type Cache struct {
	mu    sync.Mutex
	max   int
	order *list.List // front = newest; values are keys
	items map[string]*list.Element
	wavs  map[string][]byte
}

func NewCache(max int) *Cache {
	return &Cache{max: max, order: list.New(), items: map[string]*list.Element{}, wavs: map[string][]byte{}}
}

func (c *Cache) Get(key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.items[key]
	if !ok {
		return nil, false
	}
	c.order.MoveToFront(e)
	return c.wavs[key], true
}

func (c *Cache) Put(key string, v []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.items[key]; ok {
		c.order.MoveToFront(e)
		c.wavs[key] = v
		return
	}
	c.items[key] = c.order.PushFront(key)
	c.wavs[key] = v
	for c.order.Len() > c.max {
		old := c.order.Back()
		k := old.Value.(string)
		c.order.Remove(old)
		delete(c.items, k)
		delete(c.wavs, k)
	}
}
