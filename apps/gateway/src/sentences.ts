// Splits streamed LLM text into sentences so TTS can start on the first one.

/** End of sentence: . ! or ? (plus closing quotes or brackets) followed by whitespace. */
const SENTENCE_END = /[.!?]+["')\]]*\s+/g;

/** Push a long clause at a comma once the buffer gets this long, to start audio sooner. */
const LONG_CLAUSE_CHARS = 120;

export class SentenceSplitter {
  private buffer = "";

  /** Add a text delta; returns any sentences it completed. */
  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    let start = 0;
    for (const match of this.buffer.matchAll(SENTENCE_END)) {
      const end = (match.index ?? 0) + match[0].length;
      const sentence = this.buffer.slice(start, end).trim();
      if (sentence) out.push(sentence);
      start = end;
    }
    this.buffer = this.buffer.slice(start);

    if (this.buffer.length >= LONG_CLAUSE_CHARS) {
      const comma = this.buffer.lastIndexOf(", ");
      if (comma > 0) {
        out.push(this.buffer.slice(0, comma + 1).trim());
        this.buffer = this.buffer.slice(comma + 2);
      }
    }
    return out;
  }

  /** Whatever is left once the stream ends. */
  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest || null;
  }
}
