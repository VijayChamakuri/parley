import { randomUUID } from "node:crypto";
import type { SmsMessage, SmsProvider, SmsResult } from "./types";

/** Sends nothing. Keeps every message in memory; the tool also stores it in sms_messages. */
export class FakeSms implements SmsProvider {
  readonly name = "fake";
  readonly sent: SmsMessage[] = [];

  constructor(private readonly options: { fail?: boolean } = {}) {}

  async send(message: SmsMessage): Promise<SmsResult> {
    if (this.options.fail) {
      return { status: "failed", providerMessageId: null, error: "fake failure" };
    }
    this.sent.push(message);
    return { status: "sent", providerMessageId: `fake-${randomUUID()}`, error: null };
  }
}
