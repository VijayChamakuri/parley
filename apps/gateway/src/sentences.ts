// Give punctuation at the edge of a token time to acquire more context
// (for example a decimal point) before sending it to speech.
export const SENTENCE_IDLE_MS = 60;

const SENTENCE_END = /[.!?]+["')\]]*(?=\s|$)/g;
const ABBREVIATION = /(?:\b(?:mr|mrs|ms|dr|st|vs|e\.g|i\.e|a\.m|p\.m)|\b[A-Z])\.$/i;
const MIN_CLAUSE_WORDS = 3;
const LONG_CLAUSE_CHARS = 120;

function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

/**
 * clauseBreaks (EARLY_CLAUSE, ADR 0012): the opening clause may also end at a
 * semicolon, a colon or a spaced dash, not only a comma. A colon inside a
 * time ("10:30") is never a break.
 */
export interface SentenceSplitterOptions {
  clauseBreaks?: boolean;
}

const COMMA_BREAK = /(?<!\d),(?!\S)/g;
const CLAUSE_BREAK = /(?<!\d)[,;:](?!\S)|\s[—–-](?=\s)/g;

export class SentenceSplitter {
  private buffer = "";
  private hasSpoken = false;
  private readonly breaks: RegExp;

  constructor(options: SentenceSplitterOptions = {}) {
    this.breaks = options.clauseBreaks ? CLAUSE_BREAK : COMMA_BREAK;
  }

  get hasIdleBoundary(): boolean {
    return this.nextBoundary(true) === this.buffer.trimEnd().length && !!this.buffer.trim();
  }

  /** Release sentences and, at the start of the reply, one short opening clause. */
  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    for (let end = this.nextBoundary(); end !== null; end = this.nextBoundary()) {
      out.push(this.buffer.slice(0, end).trim());
      this.buffer = this.buffer.slice(end).trimStart();
      this.hasSpoken = true;
    }
    return out;
  }

  /** Whatever is left at a safe idle boundary or after the stream ends. */
  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (rest) this.hasSpoken = true;
    return rest || null;
  }

  private nextBoundary(idle = false): number | null {
    const text = this.buffer;
    // Do not split a comma inside a number, even if the next token has
    // yet to arrive. Leave one-word interjections attached to the reply.
    for (const comma of text.matchAll(this.breaks)) {
      const end = comma.index + comma[0].length;
      if (
        (!this.hasSpoken || end >= LONG_CLAUSE_CHARS) &&
        wordCount(text.slice(0, end)) >= MIN_CLAUSE_WORDS
      ) {
        // A completed sentence takes precedence over a comma in later text.
        return this.sentenceEnd(text.slice(0, end), idle) ?? end;
      }
    }
    return this.sentenceEnd(text, idle);
  }

  private sentenceEnd(text: string, idle: boolean): number | null {
    for (const match of text.matchAll(SENTENCE_END)) {
      const end = match.index + match[0].length;
      if (!idle && end === text.length) break;
      const chunk = text.slice(0, end);
      if (ABBREVIATION.test(chunk) || wordCount(chunk) < 2) continue;
      if (end === text.length && /\d\.$/.test(chunk)) continue;
      return end;
    }
    return null;
  }
}
