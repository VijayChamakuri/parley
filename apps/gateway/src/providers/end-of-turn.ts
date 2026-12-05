import type { EotTrigger } from "@parley/shared";

/** Runs fn after ms on some clock; returns a cancel function. */
export type Schedule = (fn: () => void, ms: number) => () => void;

export const wallClock: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

/**
 * Decides when the caller's turn is over. Three triggers, first one wins,
 * exactly once per utterance:
 *
 *   speech_final   the ASR's own endpointing says speech ended
 *   silence_timer  no new words for `silenceMs` after a final segment
 *   utterance_end  the ASR's slower word-gap fallback
 *
 * An utterance "opens" with a final segment that has text. New words (a
 * non-empty partial) cancel the silence timer; another final restarts it.
 * silenceMs = 0 disables the timer.
 */
export class EndOfTurnGate {
  private open = false;
  private cancelTimer: (() => void) | null = null;

  constructor(
    private readonly silenceMs: number,
    private readonly schedule: Schedule,
    private readonly onEnd: (trigger: EotTrigger) => void,
  ) {}

  /** A finalized transcript segment. */
  final(text: string): void {
    if (!text.trim()) return;
    this.open = true;
    this.stopTimer();
    if (this.silenceMs > 0) {
      this.cancelTimer = this.schedule(() => {
        this.cancelTimer = null;
        this.fire("silence_timer");
      }, this.silenceMs);
    }
  }

  /** Interim words: the caller is still talking. */
  partial(text: string): void {
    if (text.trim()) this.stopTimer();
  }

  speechFinal(): void {
    this.fire("speech_final");
  }

  utteranceEnd(): void {
    this.fire("utterance_end");
  }

  close(): void {
    this.stopTimer();
    this.open = false;
  }

  private fire(trigger: EotTrigger): void {
    if (!this.open) return;
    this.open = false;
    this.stopTimer();
    this.onEnd(trigger);
  }

  private stopTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }
}
