// AudioWorklet: microphone (any sample rate) -> 16 kHz mono PCM s16le.
// Downsamples with a box filter (average over each output sample's input
// window), which is enough for speech recognition. Posts one ArrayBuffer of
// 320 samples (20 ms) at a time to the main thread.
// `sampleRate` is a global in the AudioWorklet scope.

const TARGET_RATE = 16000;
const FRAME_SAMPLES = 320;

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    this.pending = []; // input samples not yet consumed
    this.pos = 0; // fractional read position into pending
    this.out = new Int16Array(FRAME_SAMPLES);
    this.outLen = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) this.pending.push(channel[i]);

    while (this.pos + this.ratio <= this.pending.length) {
      const start = Math.floor(this.pos);
      const end = Math.max(start + 1, Math.floor(this.pos + this.ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += this.pending[j];
      const value = sum / (end - start);
      this.out[this.outLen++] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)));
      if (this.outLen === FRAME_SAMPLES) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(FRAME_SAMPLES);
        this.outLen = 0;
      }
      this.pos += this.ratio;
    }

    const consumed = Math.floor(this.pos);
    this.pending.splice(0, consumed);
    this.pos -= consumed;
    return true;
  }
}

registerProcessor("pcm-capture", PcmCapture);
