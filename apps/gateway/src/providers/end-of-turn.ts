import type { EotTrigger } from "@parley/shared";

/** Runs fn after ms on some clock; returns a cancel function. */
export type Schedule = (fn: () => void, ms: number) => () => void;

export const wallClock: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

/**
 * Deepgram may punctuate fragments as sentences. Allow a continuation for
 * dangling booking phrases and phone numbers split between finalized segments.
 */
function soundsIncomplete(text: string): boolean {
  if (/[,—–]$/.test(text.trim())) return true;
  const tail = text.trim().replace(/[.!?,;:…]+$/, "");
  if (
    /\b(?:this coming|next|at|on|for|and|or|my (?:name|number) is|(?:phone|mobile) number is)$/i.test(
      tail,
    )
  ) {
    return true;
  }
  if (
    /\b(?:this coming|this|next|on)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(
      tail,
    )
  ) {
    return true;
  }

  const phone = /(?:^|[^\w])([+\d][\d ().-]*)$/.exec(tail)?.[1];
  if (!phone) return false;
  const digits = phone.replace(/\D/g, "").length;
  const phoneContext = /\b(?:phone|mobile|cell|(?:my|the) number)\b/i.test(tail);
  // Do not mistake a one- or two-digit appointment time for a phone fragment.
  return (
    (phoneContext || (digits >= 3 && /^[+\d][\d ().-]*$/.test(tail))) &&
    digits < (phone.startsWith("+") ? 8 : 10)
  );
}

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
 * silenceMs = 0 disables the ordinary timer. Providers may opt in to a
 * separate bounded continuation window for incomplete final transcripts.
 */
export class EndOfTurnGate {
  private transcript = "";
  private waitingForContinuation = false;
  private cancelTimer: (() => void) | null = null;

  constructor(
    private readonly silenceMs: number,
    private readonly schedule: Schedule,
    private readonly onEnd: (trigger: EotTrigger) => void,
    private readonly continuationMs = 0,
  ) {}

  /** A finalized transcript segment. */
  final(text: string): void {
    if (!text.trim()) return;
    this.transcript = this.transcript ? `${this.transcript} ${text}` : text;
    this.waitingForContinuation = this.continuationMs > 0 && soundsIncomplete(this.transcript);
    this.armTimer(this.waitingForContinuation ? this.continuationMs : this.silenceMs);
  }

  /** If speech resumes on an unfinished line, allow time for the next final. */
  speechStarted(): void {
    if (this.waitingForContinuation) this.armTimer(this.continuationMs);
  }

  /** Interim words: the caller is still talking. */
  partial(text: string): void {
    if (!text.trim()) return;
    if (this.waitingForContinuation) this.armTimer(this.continuationMs);
    else this.stopTimer();
  }

  speechFinal(): void {
    if (!this.waitingForContinuation) this.fire("speech_final");
  }

  utteranceEnd(): void {
    if (!this.waitingForContinuation) this.fire("utterance_end");
  }

  close(): void {
    this.stopTimer();
    this.transcript = "";
    this.waitingForContinuation = false;
  }

  private armTimer(ms: number): void {
    this.stopTimer();
    if (ms > 0) this.cancelTimer = this.schedule(() => this.fire("silence_timer"), ms);
  }

  private fire(trigger: EotTrigger): void {
    if (!this.transcript) return;
    this.close();
    this.onEnd(trigger);
  }

  private stopTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }
}
