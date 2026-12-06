import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadRootEnv } from "@parley/db";
import { MULAW_SAMPLE_RATE } from "@parley/shared";
import { z } from "zod";
import { listScenarios, REPO_ROOT } from "../bench/scenarios";
import { CARTESIA_VERSION } from "../providers/cartesia";

const voicesSchema = z.object({
  data: z.array(
    z.object({ id: z.string().min(1), name: z.string(), is_owner: z.boolean().optional() }),
  ),
});

async function generate(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: "string" },
      "max-chars": { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const dir = join(REPO_ROOT, "sim", "audio", "scenarios");
  const pending = listScenarios()
    .flatMap((scenario) =>
      scenario.caller_turns.map(({ text }, i) => ({
        file: join(dir, `${scenario.id}-${i + 1}.wav`),
        voice: scenario.voice,
        text,
      })),
    )
    .filter(({ file }) => !existsSync(file));
  const chars = pending.reduce((sum, { text }) => sum + [...text].length, 0);
  console.log(`${pending.length} missing clips, ${chars} Cartesia input characters`);
  if (values["dry-run"] || !pending.length) return;
  const cap = Number(values["max-chars"]);
  if (values.mode !== "real" || !Number.isSafeInteger(cap) || cap < chars) {
    throw new Error("Synthesis requires --mode real and --max-chars covering the printed total");
  }
  loadRootEnv();
  const apiKey = process.env.CARTESIA_API_KEY;
  if (!apiKey) throw new Error("Missing CARTESIA_API_KEY");
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Cartesia-Version": CARTESIA_VERSION,
    "Content-Type": "application/json",
  };
  const request = async (path: string, init?: RequestInit) => {
    const res = await fetch(`https://api.cartesia.ai${path}`, {
      ...init,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(25_000),
    }).catch(() => {
      throw new Error("Could not reach Cartesia");
    });
    if (!res.ok) throw new Error(`Cartesia rejected the request (HTTP ${res.status})`);
    return res;
  };

  const ids = new Map<string, string>();
  for (const label of new Set(pending.map(({ voice }) => voice))) {
    const response = await request(
      `/voices?${new URLSearchParams({ q: label, language: "en", limit: "100" })}`,
    );
    const voices = voicesSchema.parse(await response.json());
    const voice = voices.data.find(
      (v) => !v.is_owner && v.name.toLowerCase() === label.toLowerCase(),
    );
    if (!voice) throw new Error(`No Cartesia library voice named ${label}`);
    ids.set(label, voice.id);
  }

  mkdirSync(dir, { recursive: true });
  for (const { file, voice, text } of pending) {
    const response = await request("/tts/bytes", {
      method: "POST",
      body: JSON.stringify({
        model_id: process.env.CARTESIA_MODEL || "sonic-3",
        transcript: text,
        voice: { mode: "id", id: ids.get(voice) },
        language: "en",
        output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: MULAW_SAMPLE_RATE },
      }),
    });
    const pcm = Buffer.from(await response.arrayBuffer());
    if (!pcm.length || pcm.length % 2)
      throw new Error("Cartesia returned an invalid PCM16 payload");
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // linear PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(MULAW_SAMPLE_RATE, 24);
    header.writeUInt32LE(MULAW_SAMPLE_RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    writeFileSync(file, Buffer.concat([header, pcm]), { flag: "wx" });
  }
  console.log(`Generated ${pending.length} caller WAVs`);
}

try {
  await generate();
} catch (error) {
  // Vendor response bodies and headers may carry credential data.
  console.error(
    error instanceof z.ZodError
      ? "Cartesia returned an unexpected voice list"
      : (error as Error).message,
  );
  process.exitCode = 1;
}
