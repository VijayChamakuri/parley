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

  it("has a safe idle boundary at sentence punctuation without the next token", () => {
    const s = new SentenceSplitter();
    expect(s.push("I can help!")).toEqual([]);
    expect(s.hasIdleBoundary).toBe(true);
    expect(s.flush()).toBe("I can help!");
    expect(s.push(" What time works?")).toEqual([]);
    expect(s.flush()).toBe("What time works?");
  });

  it("releases a meaningful opening clause but keeps one-word acknowledgments together", () => {
    const s = new SentenceSplitter();
    expect(s.push("Sure,")).toEqual([]);
    expect(s.push(" I can help,")).toEqual(["Sure, I can help,"]);
    expect(s.push(" and Friday is open,")).toEqual([]);
    expect(s.flush()).toBe("and Friday is open,");
  });

  it("does not treat a token-ending decimal point, number separator or title as a boundary", () => {
    const s = new SentenceSplitter();
    expect(s.push("It costs 3.")).toEqual([]);
    expect(s.hasIdleBoundary).toBe(false);
    expect(s.push("50. Ask Dr.")).toEqual(["It costs 3.50."]);
    expect(s.hasIdleBoundary).toBe(false);
    expect(s.push(" Lee for details. ")).toEqual(["Ask Dr. Lee for details."]);
    const number = new SentenceSplitter();
    expect(number.push("The price is 1,")).toEqual([]);
    expect(number.push("000 dollars. ")).toEqual(["The price is 1,000 dollars."]);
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
