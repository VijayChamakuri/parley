import { describe, expect, it } from "vitest";
import { luhnValid, maskedPhone, redactPii, redactStoredText } from "../src/redact";

describe("redactPii", () => {
  it.each([
    // Card numbers (Luhn-valid test numbers), plain and grouped.
    ["card, plain 16", "card 4111111111111111 please", "card [card] please"],
    ["card, spaced", "it's 4111 1111 1111 1111.", "it's [card]."],
    ["card, dashed", "5500-0000-0000-0004", "[card]"],
    ["card, 15-digit amex", "3782 822463 10005", "[card]"],
    ["card, 13 digits", "4222222222222", "[card]"],
    ["card, 19 digits", "6304000000000000000 ok", "[card] ok"],
    // SSNs.
    ["ssn, dashed", "my ssn is 123-45-6789", "my ssn is [ssn]"],
    ["ssn, spaced", "123 45 6789", "[ssn]"],
    // Emails.
    ["email", "write to sam.lee+cuts@example.co.uk today", "write to [email] today"],
    // Phones keep the last 4 digits.
    ["phone, E.164", "call +13175550100", "call [phone ending 0100]"],
    ["phone, dashed", "317-555-0100", "[phone ending 0100]"],
    ["phone, dotted", "317.555.0100", "[phone ending 0100]"],
    ["phone, parentheses", "(317) 555-0100", "[phone ending 0100]"],
    ["phone, plain 10", "it's 3175550100.", "it's [phone ending 0100]."],
    ["phone, +1 with groups", "+1 (317) 555-0100", "[phone ending 0100]"],
    ["phone, 1 prefix", "1-317-555-0100", "[phone ending 0100]"],
    ["phone, international", "+44 20 7946 0958", "[phone ending 0958]"],
    [
      "several kinds",
      "Sam, 317-555-0100, sam@example.com, card 4111111111111111, ssn 123-45-6789",
      "Sam, [phone ending 0100], [email], card [card], ssn [ssn]",
    ],
  ])("masks %s", (_label, input, expected) => {
    expect(redactPii(input)).toBe(expected);
  });

  it.each([
    ["a time", "Saturday at 10:30 works"],
    ["a 24h time with seconds", "at 15:42:17.250"],
    ["a price", "a haircut is $45.00, beard trim $1,250.50"],
    ["an ISO date", "on 2026-12-09"],
    ["an ISO timestamp", "2026-12-09T15:42:17.250Z"],
    ["a US date", "on 12/09/2026"],
    ["a booking id (uuid)", "booking 00000000-0000-4000-8000-000000000001 confirmed"],
    ["another uuid", "call 3f2a2118-3cf0-7565-a0d0-4fff21aaa72c"],
    ["a Luhn-invalid 16-digit run", "order 4111111111111112"],
    ["a short number", "party of 4 at 7"],
    ["a 7-digit local number", "555-0100"],
    ["a duration", "took 2256 ms"],
    ["a CallSid", "CA0123456789abcdef0123456789abcdef"],
    ["an address number", "123 Main Street, Suite 400"],
    ["an SSN in a never-issued range", "000-12-3456 and 666-12-3456"],
    ["a version", "nova-3 v1.2.3"],
  ])("leaves %s alone", (_label, input) => {
    expect(redactPii(input)).toBe(input);
  });

  it("can mask only some kinds", () => {
    const text = "Sam, 317-555-0100, sam@example.com, card 4111111111111111, ssn 123-45-6789";
    expect(redactStoredText(text)).toBe(
      "Sam, 317-555-0100, sam@example.com, card [card], ssn [ssn]",
    );
    expect(redactPii(text, { phones: false, emails: false, cards: false })).toBe(
      "Sam, 317-555-0100, sam@example.com, card 4111111111111111, ssn [ssn]",
    );
  });

  it("checks Luhn", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(luhnValid("79927398713")).toBe(true);
  });

  it("masks a stored phone for lists", () => {
    expect(maskedPhone("+13175550100")).toBe("•••• 0100");
    expect(maskedPhone(null)).toBe("—");
  });
});
