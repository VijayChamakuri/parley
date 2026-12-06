// Outbound SMS. FakeSms is the default (PARLEY_SMS=fake) and the only one
// tests and CI use. TwilioSms sends real texts and costs money.

export interface SmsMessage {
  /** E.164. */
  to: string;
  body: string;
}

export interface SmsResult {
  status: "sent" | "failed";
  providerMessageId: string | null;
  /** Short reason when failed. Never includes credentials. */
  error: string | null;
}

export interface SmsProvider {
  readonly name: "fake" | "twilio";
  send(message: SmsMessage): Promise<SmsResult>;
}
