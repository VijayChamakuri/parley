import type { ServerMessage } from "@parley/shared";

// Bounded outbound audio queue with socket backpressure.
//
// Frames go out only while the socket's bufferedAmount is below a high-water
// mark; otherwise they wait in a queue that has a hard cap. When the cap is
// reached new frames are dropped (and counted) rather than growing memory.

export interface Transport {
  sendMessage(message: ServerMessage): void;
  sendAudio(frame: Uint8Array): void;
  /** Phone playback uses a remote acknowledgement instead of a local estimate. */
  sendPlaybackMark?(name: string): void;
  /** Bytes queued in the socket but not yet sent. */
  bufferedAmount(): number;
  isOpen(): boolean;
}

export interface OutboundOptions {
  /** Max frames waiting in the queue. */
  maxQueuedFrames: number;
  /** Stop sending while the socket buffers at least this many bytes. */
  highWaterBytes: number;
  /** How often to retry while the socket is backed up. */
  retryMs: number;
}

export const DEFAULT_OUTBOUND: OutboundOptions = {
  // 40 ms frames, so 30 s of audio.
  maxQueuedFrames: 750,
  highWaterBytes: 64 * 1024,
  retryMs: 10,
};

export class OutboundAudio {
  private readonly queue: Uint8Array[] = [];
  private timer: NodeJS.Timeout | null = null;
  /** Largest queue length seen, for tests and logs. */
  peakQueued = 0;
  dropped = 0;
  sent = 0;

  constructor(
    private readonly transport: Transport,
    private readonly onSent: (frame: Uint8Array) => void,
    private readonly onDrained: () => void,
    private readonly options: OutboundOptions = DEFAULT_OUTBOUND,
  ) {}

  get queued(): number {
    return this.queue.length;
  }

  /** Queue a frame and try to send. Returns false if the frame was dropped. */
  enqueue(frame: Uint8Array): boolean {
    if (this.queue.length >= this.options.maxQueuedFrames) {
      this.dropped += 1;
      return false;
    }
    this.queue.push(frame);
    this.peakQueued = Math.max(this.peakQueued, this.queue.length);
    this.pump();
    return true;
  }

  /** Drop everything queued (barge-in). */
  clear(): void {
    this.queue.length = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  pump(): void {
    if (this.timer) return;
    while (this.queue.length > 0) {
      if (!this.transport.isOpen()) {
        this.clear();
        return;
      }
      if (this.transport.bufferedAmount() >= this.options.highWaterBytes) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, this.options.retryMs);
        return;
      }
      const frame = this.queue.shift() as Uint8Array;
      this.transport.sendAudio(frame);
      this.sent += 1;
      this.onSent(frame);
    }
    this.onDrained();
  }
}
