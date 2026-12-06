import type { SmsMessage, SmsProvider, SmsResult } from "./types";

// Twilio Programmable Messaging over its REST API (no SDK). Used only when
// PARLEY_SMS=twilio. Real messages cost money: never used in tests or CI.

export interface TwilioOptions {
  accountSid: string;
  authToken: string;
  /** E.164 sender number on the Twilio account. */
  from: string;
  fetch?: typeof fetch;
}

export class TwilioSms implements SmsProvider {
  readonly name = "twilio";

  constructor(private readonly options: TwilioOptions) {}

  async send({ to, body }: SmsMessage): Promise<SmsResult> {
    const { accountSid, authToken, from } = this.options;
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
    try {
      const res = await (this.options.fetch ?? fetch)(url, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ To: to, From: from, Body: body }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { sid?: string; message?: string };
      if (!res.ok) {
        return { status: "failed", providerMessageId: null, error: `HTTP ${res.status}` };
      }
      return { status: "sent", providerMessageId: json.sid ?? null, error: null };
    } catch (error) {
      return { status: "failed", providerMessageId: null, error: (error as Error).name };
    }
  }
}
