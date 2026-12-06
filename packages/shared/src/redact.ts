// PII redaction (ADR 0010). One module, used by the gateway logger, the turn
// store and the dashboard, so every place masks the same things the same way.
//
// - Card numbers: 13 to 19 digits, optionally grouped by spaces or dashes,
//   that pass the Luhn check. A digit run that fails Luhn is left alone.
// - US Social Security numbers: 3-2-4 digits with matching dash or space
//   separators, skipping ranges the SSA never issues (000, 666, 9xx, 00, 0000).
// - Email addresses.
// - Phone numbers: E.164 (+13175550100), +CC with groups, and US numbers with
//   or without separators and parentheses. The last 4 digits stay visible.
//
// Times (10:30), prices ($45.00), dates (2026-12-09, 12/09/2026) and UUIDs
// do not match: digit runs touching letters, dashes or other digits are not
// phone or card candidates.

export interface RedactOptions {
  cards?: boolean;
  ssns?: boolean;
  emails?: boolean;
  phones?: boolean;
}

const ALL: Required<RedactOptions> = { cards: true, ssns: true, emails: true, phones: true };

export const CARD_MASK = "[card]";
export const SSN_MASK = "[ssn]";
export const EMAIL_MASK = "[email]";

/** "[phone ending 0100]": the masked form keeps the last 4 digits. */
export function phoneMask(digits: string): string {
  return `[phone ending ${digits.slice(-4)}]`;
}

/** Digit runs must not touch a word character, dash, dot, slash or colon on either side. */
const EDGE_BEFORE = String.raw`(?<![\w\-./:$])`;
const EDGE_AFTER = String.raw`(?![\w\-/:]|\.\d)`;

const CARD = new RegExp(`${EDGE_BEFORE}\\d(?:[ -]?\\d){12,18}${EDGE_AFTER}`, "g");
const SSN = new RegExp(
  `${EDGE_BEFORE}(?!000|666|9\\d\\d)\\d{3}([- ])(?!00)\\d{2}\\1(?!0000)\\d{4}${EDGE_AFTER}`,
  "g",
);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE = new RegExp(
  [
    // +CC followed by 7 to 14 more digits, optionally in groups.
    String.raw`(?<![\w+])\+\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,5}`,
    // US: optional 1, area code (optionally in parentheses), exchange, line.
    String.raw`${EDGE_BEFORE}(?:1[ .-]?)?(?:\(\d{3}\)\s?|\d{3}[ .-]?)\d{3}[ .-]?\d{4}`,
  ]
    .map((p) => `(?:${p})${EDGE_AFTER}`)
    .join("|"),
  "g",
);

/** Luhn checksum over a string of digits. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const digitsOf = (s: string) => s.replace(/\D/g, "");

/** Mask PII in free text. Every kind is on unless an option turns it off. */
export function redactPii(text: string, options: RedactOptions = ALL): string {
  const o = { ...ALL, ...options };
  let out = text;
  if (o.emails) out = out.replace(EMAIL, EMAIL_MASK);
  if (o.cards) {
    out = out.replace(CARD, (match) => {
      const digits = digitsOf(match);
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) ? CARD_MASK : match;
    });
  }
  if (o.ssns) out = out.replace(SSN, SSN_MASK);
  if (o.phones) {
    out = out.replace(PHONE, (match) => {
      const digits = digitsOf(match);
      return digits.length >= 8 && digits.length <= 15 ? phoneMask(digits) : match;
    });
  }
  return out;
}

/**
 * What stored turn text keeps out: card numbers and SSNs only. Phone numbers,
 * names and emails stay, because booking and the confirmation text need them.
 */
export function redactStoredText(text: string): string {
  return redactPii(text, { cards: true, ssns: true, emails: false, phones: false });
}

/** A stored E.164 number for list views: "•••• 0100". */
export function maskedPhone(phone: string | null | undefined): string {
  if (!phone) return "—";
  return `•••• ${digitsOf(phone).slice(-4)}`;
}
