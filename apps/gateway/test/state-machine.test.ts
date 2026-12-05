import { SESSION_STATES, type SessionState } from "@parley/shared";
import { describe, expect, it } from "vitest";
import {
  canTransition,
  IllegalTransitionError,
  StateMachine,
  TRANSITIONS,
} from "../src/state-machine";

const allowed: [SessionState, SessionState][] = Object.entries(TRANSITIONS).flatMap(([from, tos]) =>
  tos.map((to) => [from as SessionState, to] as [SessionState, SessionState]),
);
const illegal: [SessionState, SessionState][] = SESSION_STATES.flatMap((from) =>
  SESSION_STATES.filter((to) => !TRANSITIONS[from].includes(to)).map(
    (to) => [from, to] as [SessionState, SessionState],
  ),
);

describe("state machine", () => {
  it("lists exactly the expected transitions", () => {
    expect(allowed).toEqual([
      ["listening", "thinking"],
      ["listening", "ended"],
      ["thinking", "speaking"],
      ["thinking", "listening"],
      ["thinking", "interrupted"],
      ["thinking", "ended"],
      ["speaking", "listening"],
      ["speaking", "interrupted"],
      ["speaking", "ended"],
      ["interrupted", "listening"],
      ["interrupted", "ended"],
    ]);
  });

  it.each(allowed)("allows %s -> %s", (from, to) => {
    const changes: string[] = [];
    const sm = new StateMachine(from, (next, prev) => changes.push(`${prev}->${next}`));
    expect(canTransition(from, to)).toBe(true);
    sm.to(to);
    expect(sm.state).toBe(to);
    expect(changes).toEqual([`${from}->${to}`]);
  });

  it.each(illegal)("rejects %s -> %s", (from, to) => {
    const sm = new StateMachine(from);
    expect(canTransition(from, to)).toBe(false);
    expect(() => sm.to(to)).toThrow(IllegalTransitionError);
    expect(sm.state).toBe(from);
  });

  it("treats ended as terminal", () => {
    expect(TRANSITIONS.ended).toEqual([]);
  });
});
