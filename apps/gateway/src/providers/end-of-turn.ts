import type { EotReason, EotTrigger } from "@parley/shared";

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
export const DEFAULT_PHONE_CONTINUATION_MS = 2500;

export function soundsIncomplete(text: string): boolean {
  if (hasTrailingPhoneFragment(text) || /[,—–]$/.test(text.trim())) return true;
  const tail = withoutEndingPunctuation(text);
  return (
    /\b(?:this coming|next|at|on|for|and|or|my (?:name|number) is|(?:phone|mobile) number is)$/i.test(
      tail,
    ) ||
    (!/\?["')\]]*$/.test(text.trim()) &&
      /\b(?:this|(?:this coming|this|next|on)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))$/i.test(
        tail,
      ))
  );
}

function withoutEndingPunctuation(text: string): string {
  return text.trim().replace(/[.!?,;:…]+$/, "");
}

export function hasTrailingPhoneFragment(text: string): boolean {
  const tail = withoutEndingPunctuation(text);
  const phone = /(?:^|[^\w])([+\d][\d ().-]*)$/.exec(tail)?.[1];
  if (!phone) return false;
  const digits = phone.replace(/\D/g, "").length;
  const phoneContext = /\b(?:phone|mobile|cell|(?:my|the) number)\b/i.test(tail);
  if (!phoneContext && (digits < 3 || !/^[+\d][\d ().-]*$/.test(tail))) return false;
  return phone.startsWith("+") ? digits < 8 : digits < 10 && digits !== 7;
}

/** Ends in sentence punctuation (optionally closed by a quote or bracket). */
export function endsSentence(text: string): boolean {
  return /[.!?]["')\]]*$/.test(text.trim());
}

/** Why the turn ended and how long after the last final segment (ADR 0012). */
export interface EndOfTurnDetails {
  reason: EotReason;
  /** ms from the last final segment to the end of turn, on the gate's clock. */
  waitMs: number | null;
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
  private continuationWaitMs = 0;
  private cancelTimer: (() => void) | null = null;
  private lastFinalAt: number | null = null;
  /** The armed timer is the continuation window. */
  private continuationArmed = false;
  private completeArmed = false;

  /**
   * completeMs (ADR 0012, END_OF_TURN_COMPLETE_MS): the silence window after
   * a final that ends a sentence and does not sound unfinished; 0 keeps
   * silenceMs for every line. now is the gate's clock for waitMs.
   */
  constructor(
    private readonly silenceMs: number,
    private readonly schedule: Schedule,
    private readonly onEnd: (trigger: EotTrigger, details: EndOfTurnDetails) => void,
    private readonly continuationMs = 0,
    private readonly completeMs = 0,
    private readonly now: () => number = Date.now,
    private readonly phoneContinuationMs = continuationMs,
  ) {}

  /** A finalized transcript segment. */
  final(text: string): void {
    if (!text.trim()) return;
    this.transcript = this.transcript ? `${this.transcript} ${text}` : text;
    this.lastFinalAt = this.now();
    const incomplete = soundsIncomplete(this.transcript);
    this.continuationWaitMs = hasTrailingPhoneFragment(this.transcript)
      ? this.phoneContinuationMs
      : incomplete
        ? this.continuationMs
        : 0;
    const complete =
      this.completeMs > 0 && this.silenceMs > 0 && !incomplete && endsSentence(this.transcript);
    this.armTimer(
      this.continuationWaitMs > 0
        ? this.continuationWaitMs
        : complete
          ? Math.min(this.completeMs, this.silenceMs)
          : this.silenceMs,
      this.continuationWaitMs > 0,
    );
    this.completeArmed = complete;
  }

  /** Allow resumed speech to continue without an early turn decision. */
  speechStarted(): void {
    if (this.continuationWaitMs > 0) this.armTimer(this.continuationWaitMs, true);
    else if (this.completeArmed && this.lastFinalAt !== null) {
      // Keep the original final's normal deadline. An onset without words
      // may be noise, and must not prolong the turn past that deadline.
      const remaining = this.silenceMs - (this.now() - this.lastFinalAt);
      if (remaining > 0) this.armTimer(remaining);
      else this.fire("silence_timer");
    }
  }

  /** Interim words: the caller is still talking. */
  partial(text: string): void {
    if (!text.trim()) return;
    if (this.continuationWaitMs > 0) this.armTimer(this.continuationWaitMs, true);
    else this.stopTimer();
  }

  speechFinal(): void {
    if (this.continuationWaitMs === 0) this.fire("speech_final");
  }

  utteranceEnd(): void {
    if (this.continuationWaitMs === 0) this.fire("utterance_end");
  }

  close(): void {
    this.stopTimer();
    this.transcript = "";
    this.continuationWaitMs = 0;
  }

  private armTimer(ms: number, continuation = false): void {
    this.stopTimer();
    this.continuationArmed = continuation;
    if (ms > 0) this.cancelTimer = this.schedule(() => this.fire("silence_timer"), ms);
  }

  private fire(trigger: EotTrigger): void {
    if (!this.transcript) return;
    const reason: EotReason =
      trigger === "silence_timer" && this.continuationArmed ? "continuation" : trigger;
    const waitMs = this.lastFinalAt === null ? null : Math.max(0, this.now() - this.lastFinalAt);
    this.close();
    this.lastFinalAt = null;
    this.onEnd(trigger, { reason, waitMs });
  }

  private stopTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.completeArmed = false;
  }
}
