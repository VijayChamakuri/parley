import { createHmac } from "node:crypto";
import { TWILIO_WHISPER_PATH } from "@parley/shared";
import { safeEqual } from "./signature";

// Live-call control for warm transfer (M6, ADR 0011). The fake is the default
// and only records the transfer. The Twilio implementation redirects the live
// call with the REST API: <Dial> the staff number, and play a one-line
// whisper to the staff member before the caller is connected. It is unit-
// tested with an injected fetch only; this repo never calls it for real.

export interface TransferRequest {
  /** Twilio CallSid of the live call. */
  providerCallId: string;
  /** E.164 number of the staff member. */
  to: string;
  /** One line read to the staff member before the caller is connected. */
  summary: string;
}

export interface TelephonyControl {
  readonly name: "fake" | "twilio";
  transfer(request: TransferRequest): Promise<void>;
}

export class FakeTelephony implements TelephonyControl {
  readonly name = "fake";
  readonly transfers: TransferRequest[] = [];
  async transfer(request: TransferRequest): Promise<void> {
    this.transfers.push(request);
  }
}

export interface TwilioTelephonyConfig {
  accountSid: string;
  authToken: string;
  /** HTTPS origin Twilio fetches the whisper from. */
  publicBaseUrl: string;
  /** Signs the whisper text so the whisper route speaks only what Parley asked for. */
  whisperSecret: string;
}

const XML: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};
export const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (c) => XML[c] ?? c);

export function whisperSignature(summary: string, secret: string): string {
  return createHmac("sha256", secret).update(`whisper:${summary}`).digest("base64url");
}

export function validWhisperSignature(summary: string, sig: string, secret: string): boolean {
  return safeEqual(sig, whisperSignature(summary, secret));
}

/** The TwiML that replaces the live call: dial the staff number with a whisper. */
export function transferTwiml(request: TransferRequest, cfg: TwilioTelephonyConfig): string {
  const whisper = new URL(TWILIO_WHISPER_PATH, cfg.publicBaseUrl);
  whisper.searchParams.set("summary", request.summary);
  whisper.searchParams.set("sig", whisperSignature(request.summary, cfg.whisperSecret));
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response><Dial>` +
    `<Number url="${xmlEscape(whisper.href)}">${xmlEscape(request.to)}</Number>` +
    `</Dial></Response>`
  );
}

export class TwilioTelephony implements TelephonyControl {
  readonly name = "twilio";

  constructor(
    private readonly cfg: TwilioTelephonyConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async transfer(request: TransferRequest): Promise<void> {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.cfg.accountSid)}/Calls/${encodeURIComponent(request.providerCallId)}.json`;
    const auth = Buffer.from(`${this.cfg.accountSid}:${this.cfg.authToken}`).toString("base64");
    const res = await this.fetcher(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ Twiml: transferTwiml(request, this.cfg) }),
      signal: AbortSignal.timeout(10_000),
    });
    // Never include the response body: it can echo account details.
    if (!res.ok) throw new Error(`Twilio call update failed with HTTP ${res.status}`);
  }
}

/** The whisper TwiML for the staff member's leg. */
export function whisperTwiml(summary: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${xmlEscape(summary)}</Say></Response>`;
}
