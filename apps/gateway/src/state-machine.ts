import type { SessionState } from "@parley/shared";

/**
 * Allowed per-call state transitions. Anything not listed is a bug.
 *
 *   listening   -> thinking     caller finished a turn
 *   thinking    -> speaking     first agent audio frame sent
 *   thinking    -> listening    the agent had nothing to say, or the LLM failed
 *   thinking    -> interrupted  caller spoke again before the agent answered
 *   speaking    -> listening    agent audio finished playing
 *   speaking    -> interrupted  barge-in
 *   interrupted -> listening    barge-in handled
 *   any but ended -> ended      session over
 */
export const TRANSITIONS: Readonly<Record<SessionState, readonly SessionState[]>> = {
  listening: ["thinking", "ended"],
  thinking: ["speaking", "listening", "interrupted", "ended"],
  speaking: ["listening", "interrupted", "ended"],
  interrupted: ["listening", "ended"],
  ended: [],
};

export function canTransition(from: SessionState, to: SessionState): boolean {
  return TRANSITIONS[from].includes(to);
}

export class IllegalTransitionError extends Error {
  override name = "IllegalTransitionError";
  constructor(
    readonly from: SessionState,
    readonly to: SessionState,
  ) {
    super(`Illegal state transition ${from} -> ${to}`);
  }
}

/** Holds the current state and enforces TRANSITIONS. Pure: no I/O. */
export class StateMachine {
  #state: SessionState;

  constructor(
    initial: SessionState = "listening",
    private readonly onChange?: (to: SessionState, from: SessionState) => void,
  ) {
    this.#state = initial;
  }

  get state(): SessionState {
    return this.#state;
  }

  is(...states: SessionState[]): boolean {
    return states.includes(this.#state);
  }

  /** Move to `to`, or throw IllegalTransitionError. */
  to(to: SessionState): void {
    const from = this.#state;
    if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
    this.#state = to;
    this.onChange?.(to, from);
  }
}
