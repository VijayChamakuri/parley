import { describe, expect, it } from "vitest";
import { SentenceSplitter } from "../src/sentences";

describe("sentence splitter", () => {
  it("emits sentences as soon as they complete", () => {
    const s = new SentenceSplitter();
    expect(s.push("Thanks for ")).toEqual([]);
    expect(s.push("calling. How can")).toEqual(["Thanks for calling."]);
    expect(s.push(" I help? ")).toEqual(["How can I help?"]);
    expect(s.flush()).toBeNull();
  });

  it("does not split decimals or unfinished endings", () => {
    const s = new SentenceSplitter();
    expect(s.push("It costs 3.50 dollars")).toEqual([]);
    expect(s.flush()).toBe("It costs 3.50 dollars");
  });

  it("keeps closing quotes with the sentence", () => {
    const s = new SentenceSplitter();
    expect(s.push('He said "hi!" Then left.')).toEqual(['He said "hi!"']);
    expect(s.flush()).toBe("Then left.");
  });

  it("splits a long clause at a comma", () => {
    const s = new SentenceSplitter();
    const out = s.push(`${"word ".repeat(26)}and more, still going`);
    expect(out).toHaveLength(1);
    expect(out[0]?.endsWith("more,")).toBe(true);
    expect(s.flush()).toBe("still going");
  });
});
