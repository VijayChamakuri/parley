import { AUDIO_SAMPLE_RATE } from "@parley/shared";

/** Delay before the first buffer of a burst plays, to absorb network jitter. */
const JITTER_BUFFER_S = 0.08;

/**
 * Plays agent audio (16 kHz PCM s16le) through Web Audio, scheduling buffers
 * back to back. flush() stops everything immediately (barge-in).
 */
export class AgentPlayer {
  private nextTime = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();

  constructor(private readonly ctx: AudioContext) {}

  /**
   * Queue samples. Returns the wall-clock time (ms) they will start playing
   * when they begin a new burst, or null if they continue the current one.
   */
  play(samples: Int16Array): number | null {
    const buffer = this.ctx.createBuffer(1, samples.length, AUDIO_SAMPLE_RATE);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) data[i] = (samples[i] ?? 0) / 32768;

    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);

    const now = this.ctx.currentTime;
    let burstStart: number | null = null;
    if (this.nextTime < now) {
      this.nextTime = now + JITTER_BUFFER_S;
      burstStart = Date.now() + JITTER_BUFFER_S * 1000;
    }
    source.start(this.nextTime);
    this.nextTime += buffer.duration;
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
    return burstStart;
  }

  /** Stop all scheduled and playing audio now. */
  flush(): void {
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // already stopped
      }
    }
    this.sources.clear();
    this.nextTime = 0;
  }
}

export interface MicCapture {
  stop(): void;
}

/** Start the mic and post 20 ms PCM s16le frames (Int16Array) to onFrame. */
export async function startMic(
  ctx: AudioContext,
  onFrame: (samples: Int16Array) => void,
): Promise<MicCapture> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      // Echo cancellation keeps the agent's own voice from triggering barge-in.
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  await ctx.audioWorklet.addModule("/worklets/pcm-capture.js");
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "pcm-capture");
  node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => onFrame(new Int16Array(event.data));
  // Route through a muted gain so the graph keeps pulling the worklet.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute);
  mute.connect(ctx.destination);

  return {
    stop() {
      node.port.onmessage = null;
      source.disconnect();
      node.disconnect();
      mute.disconnect();
      for (const track of stream.getTracks()) track.stop();
    },
  };
}
