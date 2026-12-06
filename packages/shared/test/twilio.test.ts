import { expect, it } from "vitest";
import { twilioIncomingSchema, twilioOutgoingSchema, twilioVoiceFormSchema } from "../src";

const callSid = `CA${"1".repeat(32)}`;
const streamSid = `MZ${"2".repeat(32)}`;
const accountSid = `AC${"3".repeat(32)}`;
const envelope = { streamSid, sequenceNumber: "1" };
const start = {
  event: "start",
  ...envelope,
  start: {
    streamSid,
    callSid,
    accountSid,
    tracks: ["inbound"],
    customParameters: { callSid, token: "test" },
    mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
  },
};
const media = {
  event: "media",
  ...envelope,
  media: { track: "inbound", chunk: "1", timestamp: "0", payload: "/w==" },
};

it.each([
  { event: "connected", protocol: "Call", version: "1.0.0" },
  start,
  media,
  { event: "mark", ...envelope, mark: { name: "turn-1" } },
  { event: "stop", ...envelope, stop: { accountSid, callSid } },
  { event: "dtmf", ...envelope, dtmf: { track: "inbound_track", digit: "1" } },
])("accepts Twilio $event events", (event) => {
  expect(twilioIncomingSchema.safeParse(event).success).toBe(true);
});

it.each([
  {
    ...start,
    start: { ...start.start, mediaFormat: { ...start.start.mediaFormat, sampleRate: 16000 } },
  },
  { ...start, start: { ...start.start, customParameters: { callSid } } },
  { ...media, media: { ...media.media, payload: "not base64" } },
  { ...media, streamSid: "wrong" },
  { ...media, media: { ...media.media, track: "outbound" } },
  { event: "connected", protocol: "Other", version: "1.0.0" },
  { event: "unexpected" },
])("rejects malformed media protocol messages (%j)", (event) => {
  expect(twilioIncomingSchema.safeParse(event).success).toBe(false);
});

it("validates outgoing control messages and the inbound voice form", () => {
  expect(twilioOutgoingSchema.safeParse({ event: "clear", streamSid }).success).toBe(true);
  expect(
    twilioVoiceFormSchema.safeParse({ CallSid: callSid, From: "anonymous", To: "+13175550100" })
      .success,
  ).toBe(true);
  expect(twilioVoiceFormSchema.safeParse({ CallSid: "bad" }).success).toBe(false);
});
