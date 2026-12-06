import {
  normalizePhone,
  TWILIO_MEDIA_PATH,
  twilioVoiceFormSchema,
  UNKNOWN_NUMBER_LINE,
} from "@parley/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { PhoneConfig } from "../config";
import { validTwilioSignature } from "./signature";
import { createStreamToken } from "./stream-token";

const XML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function parameter(name: string, value: string): string {
  return `<Parameter name="${name}" value="${value.replace(/[&<>"']/g, (c) => XML_ENTITIES[c] ?? c)}"/>`;
}

/**
 * The tenant that owns a dialled number (M5), or null for a number no tenant
 * owns, which is rejected (M6).
 */
export type ResolveTenant = (dialled: string | null) => Promise<string | null>;

export async function handleTwilioVoice(
  req: FastifyRequest,
  reply: FastifyReply,
  config: PhoneConfig,
  resolveTenant: ResolveTenant,
) {
  const signature = req.headers["x-twilio-signature"];
  if (typeof signature !== "string" || typeof req.body !== "string") return reply.code(403).send();

  const fields = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(req.body)) {
    // Twilio Voice delivers one value per field. Reject ambiguous field values.
    if (fields.has(key)) return reply.code(403).send();
    fields.set(key, value);
  }
  if (
    !validTwilioSignature(
      config.PUBLIC_BASE_URL + req.raw.url,
      fields,
      signature,
      config.TWILIO_AUTH_TOKEN,
    )
  ) {
    return reply.code(403).send();
  }
  const parsed = twilioVoiceFormSchema.safeParse(Object.fromEntries(fields));
  if (!parsed.success) return reply.code(400).send();
  const { CallSid, From, To } = parsed.data;
  const callerPhone = normalizePhone(From);
  const tenantId = await resolveTenant(To ? normalizePhone(To) : null);
  if (tenantId === null) {
    // M6: a short spoken line and a hang-up; no stream, no call row.
    return reply
      .type("text/xml; charset=utf-8")
      .header("Cache-Control", "no-store")
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${UNKNOWN_NUMBER_LINE}</Say><Hangup/></Response>`,
      );
  }
  const token = createStreamToken(
    CallSid,
    callerPhone,
    config.TWILIO_STREAM_TOKEN_SECRET,
    Date.now(),
    tenantId,
  );
  const url = new URL(TWILIO_MEDIA_PATH, config.PUBLIC_BASE_URL);
  url.protocol = "wss:";
  return reply
    .type("text/xml; charset=utf-8")
    .header("Cache-Control", "no-store")
    .send(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Response><Connect><Stream url="${url.href}">` +
        parameter("callSid", CallSid) +
        parameter("token", token) +
        parameter("tenantId", tenantId) +
        (callerPhone ? parameter("callerPhone", callerPhone) : "") +
        "</Stream></Connect></Response>",
    );
}
