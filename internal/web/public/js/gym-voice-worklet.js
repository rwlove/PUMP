// AudioWorklet for /gym/ voice commands: the microphone, resampled to 16 kHz
// mono and packed as 80 ms frames of little-endian 16-bit PCM (1280 samples),
// posted to gym-voice.js, which streams them to /api/voice.
//
// The context is opened at 16 kHz where the browser allows it, so this is
// usually a straight conversion; otherwise each output sample is the mean of
// its window of input samples (as index.js's dictation downsampler does).
class PumpVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.frame = new Int16Array(1280);
    this.n = 0;
    this.acc = 0;
    this.cnt = 0;
    this.pos = 0; // input samples into the current output window
  }

  push(v) {
    const s = Math.max(-1, Math.min(1, v));
    this.frame[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (this.n === this.frame.length) {
      this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
      this.frame = new Int16Array(1280);
      this.n = 0;
    }
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    if (this.ratio <= 1) {
      for (let i = 0; i < ch.length; i++) this.push(ch[i]);
      return true;
    }
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.cnt++;
      this.pos++;
      if (this.pos >= this.ratio) {
        this.push(this.acc / this.cnt);
        this.acc = 0;
        this.cnt = 0;
        this.pos -= this.ratio;
      }
    }
    return true;
  }
}

registerProcessor('pump-voice-capture', PumpVoiceCapture);
