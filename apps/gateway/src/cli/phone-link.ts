import { pathToFileURL } from "node:url";
import { loadRootEnv } from "@parley/db";
import { TWILIO_VOICE_PATH, twilioNumberSidSchema } from "@parley/shared";
import { z } from "zod";
import { type LinkConfig, parseLinkConfig } from "../config";

const numbers = z.object({
  incoming_phone_numbers: z.array(
    z.object({
      sid: twilioNumberSidSchema,
      phone_number: z.string(),
      voice_application_sid: z.string().nullish(),
    }),
  ),
});

export async function linkPhoneNumber(cfg: LinkConfig, fetcher = fetch): Promise<string> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers`;
  const headers = new Headers({
    Authorization: `Basic ${Buffer.from(`${cfg.TWILIO_ACCOUNT_SID}:${cfg.TWILIO_AUTH_TOKEN}`).toString("base64")}`,
  });
  const query = new URLSearchParams({ PhoneNumber: cfg.TWILIO_PHONE_NUMBER });
  const response = await fetcher(`${url}.json?${query}`, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Could not list Twilio numbers (HTTP ${response.status})`);
  const parsed = numbers.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new Error("Unexpected Twilio number list");
  const matches = parsed.data.incoming_phone_numbers.filter(
    (n) => n.phone_number === cfg.TWILIO_PHONE_NUMBER,
  );
  const [number] = matches;
  if (!number || matches.length !== 1)
    throw new Error("Expected one owned Twilio number matching TWILIO_PHONE_NUMBER");
  if (number.voice_application_sid)
    throw new Error("This number uses a TwiML App, which takes precedence over its Voice URL");

  const voiceUrl = new URL(TWILIO_VOICE_PATH, cfg.PUBLIC_BASE_URL).href;
  const updated = await fetcher(`${url}/${number.sid}.json`, {
    method: "POST",
    headers,
    body: new URLSearchParams({ VoiceUrl: voiceUrl, VoiceMethod: "POST" }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!updated.ok)
    throw new Error(`Could not update the Twilio Voice URL (HTTP ${updated.status})`);
  return voiceUrl;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadRootEnv();
  const result = parseLinkConfig(process.env);
  if (!result.success) {
    console.error(
      `Phone link requires valid values for ${result.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
    );
    process.exitCode = 1;
  } else {
    try {
      const voiceUrl = await linkPhoneNumber(result.data, (...args) =>
        fetch(...args).catch(() => {
          throw new Error("Could not reach the Twilio API");
        }),
      );
      console.log(`${result.data.TWILIO_PHONE_NUMBER} ${voiceUrl}`);
    } catch (error) {
      console.error((error as Error).message);
      process.exitCode = 1;
    }
  }
}
