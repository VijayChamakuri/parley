import { z } from "zod";
import { MULAW_SAMPLE_RATE } from "./audio";
import { providerModeSchema } from "./providers";
import { scenarioIdSchema } from "./scenario";
import { calendarDateSchema } from "./tools";

export const TWILIO_VOICE_PATH = "/twilio/voice";
export const TWILIO_MEDIA_PATH = "/twilio/media";
/** Twilio fetches the warm-transfer whisper for the staff member here (M6). */
export const TWILIO_WHISPER_PATH = "/twilio/whisper";

export const twilioCallSidSchema = z.string().regex(/^CA[0-9a-f]{32}$/i);
export const twilioAccountSidSchema = z.string().regex(/^AC[0-9a-f]{32}$/i);
export const twilioNumberSidSchema = z.string().regex(/^PN[0-9a-f]{32}$/i);
const streamSid = z.string().regex(/^MZ[0-9a-f]{32}$/i);

export const twilioVoiceFormSchema = z.looseObject({
  CallSid: twilioCallSidSchema,
  From: z.string().min(1),
  /** The dialled number; routes the call to the tenant that owns it (M5). */
  To: z.string().min(1).optional(),
});

const seq = z.string().regex(/^\d+$/);
const sequenced = { streamSid, sequenceNumber: seq };
const payload = z.base64().min(1).max(2668); // up to 250 ms of mu-law

export const twilioIncomingSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("connected"),
    protocol: z.literal("Call"),
    version: z.literal("1.0.0"),
  }),
  z.object({
    event: z.literal("start"),
    ...sequenced,
    start: z.object({
      streamSid,
      accountSid: twilioAccountSidSchema,
      callSid: twilioCallSidSchema,
      tracks: z.tuple([z.literal("inbound")]),
      customParameters: z.object({
        callSid: twilioCallSidSchema,
        token: z.string().min(1).max(200),
        scenario: scenarioIdSchema.optional(),
        simMode: providerModeSchema.optional(),
        fixture: z.literal("slot_taken").optional(),
        /** The tenant the voice webhook resolved from the dialled number; signed in the token. */
        tenantId: z.uuid().optional(),
        /** Pinned calendar date for a local bench call; refused unless PARLEY_BENCH=true. */
        calendarDate: calendarDateSchema.optional(),
        callerPhone: z
          .string()
          .regex(/^\+[1-9]\d{7,14}$/)
          .optional(),
      }),
      mediaFormat: z.object({
        encoding: z.literal("audio/x-mulaw"),
        sampleRate: z.literal(MULAW_SAMPLE_RATE),
        channels: z.literal(1),
      }),
    }),
  }),
  z.object({
    event: z.literal("media"),
    ...sequenced,
    media: z.object({ track: z.literal("inbound"), chunk: seq, timestamp: seq, payload }),
  }),
  z.object({
    event: z.literal("mark"),
    ...sequenced,
    mark: z.object({ name: z.string().min(1).max(100) }),
  }),
  z.object({
    event: z.literal("stop"),
    ...sequenced,
    stop: z.object({ callSid: twilioCallSidSchema, accountSid: twilioAccountSidSchema }),
  }),
  z.object({
    event: z.literal("dtmf"),
    ...sequenced,
    dtmf: z.object({
      track: z.enum(["inbound", "inbound_track"]),
      digit: z.string().regex(/^[0-9*#A-D]$/),
    }),
  }),
]);

export const twilioOutgoingSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("media"), streamSid, media: z.object({ payload }) }),
  z.object({
    event: z.literal("mark"),
    streamSid,
    mark: z.object({ name: z.string().min(1).max(100) }),
  }),
  z.object({ event: z.literal("clear"), streamSid }),
]);

export type TwilioOutgoing = z.infer<typeof twilioOutgoingSchema>;
