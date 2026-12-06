import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAppTestDatabase } from "@parley/db/testing";
import { type ServerMessage, wsMessageSchema } from "@parley/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { PhoneCaller } from "../src/load/phone-caller";

// Graceful drain (M6) against a real gateway process with fake providers:
// SIGTERM stops new calls (readyz 503 draining, browser sessions refused, new
// phone calls to voicemail), active calls finish or get the goodbye line at
// DRAIN_TIMEOUT_MS, recordings and call rows are written, and the process
// exits 0. A second signal exits at once.

const GATEWAY = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const secret = randomBytes(32).toString("hex");

let db: Awaited<ReturnType<typeof createAppTestDatabase>>;
let dir: string;
let gateway: ChildProcess | undefined;
let callers: PhoneCaller[] = [];

beforeAll(async () => {
  db = await createAppTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "parley-drain-"));
});
afterEach(() => {
  for (const c of callers) c.terminate();
  callers = [];
  if (gateway && gateway.exitCode === null) gateway.kill("SIGKILL");
  gateway = undefined;
});
afterAll(async () => {
  await db?.drop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

async function startGateway(drainTimeoutMs: number) {
  const port = await freePort();
  const output: string[] = [];
  gateway = spawn(process.execPath, ["--import", "tsx", GATEWAY], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      ...process.env,
      DATABASE_URL_APP: db.appUrl,
      PARLEY_PROVIDERS: "fake",
      PARLEY_SMS: "fake",
      PARLEY_RECORDINGS: "local",
      PARLEY_ENV: "test",
      RECORDINGS_DIR: dir,
      GATEWAY_PORT: String(port),
      TWILIO_STREAM_TOKEN_SECRET: secret,
      DRAIN_TIMEOUT_MS: String(drainTimeoutMs),
      LOG_LEVEL: "info",
      OTEL_ENABLED: "false",
      RETENTION_SCHEDULE: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.stdout?.on("data", (d) => output.push(String(d)));
  gateway.stderr?.on("data", (d) => output.push(String(d)));
  const baseUrl = `http://127.0.0.1:${port}`;
  await vi.waitFor(
    async () => {
      const res = await fetch(`${baseUrl}/readyz`);
      expect(res.status).toBe(200);
    },
    { timeout: 30_000, interval: 200 },
  );
  const exited = once(gateway, "exit") as Promise<[number | null, string | null]>;
  return { baseUrl, exited, output };
}

async function phoneCall(baseUrl: string) {
  const caller = await PhoneCaller.connect({ baseUrl, secret });
  callers.push(caller);
  return caller;
}

const greeted = (c: PhoneCaller) => c.hasMark((m) => m.endsWith("-greeting"));

async function readyz(baseUrl: string) {
  const res = await fetch(`${baseUrl}/readyz`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function browserSession(baseUrl: string) {
  const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/v1/session`);
  await once(ws, "open");
  const messages: ServerMessage[] = [];
  ws.on("message", (data, binary) => {
    if (!binary) messages.push(wsMessageSchema.parse(JSON.parse(String(data))) as ServerMessage);
  });
  const closed = once(ws, "close");
  ws.send(
    JSON.stringify({
      type: "session.start",
      audio: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
    }),
  );
  const [code] = (await closed) as [number];
  return { code, messages };
}

const callRows = () =>
  db.owner<
    {
      provider_call_id: string;
      status: string;
      outcome: string | null;
      voicemail_reason: string | null;
      recordings: number;
    }[]
  >`select c.provider_call_id, c.status, c.outcome, c.voicemail_reason,
           (select count(*)::int from recordings r where r.call_id = c.id) as recordings
    from calls c`;

describe("graceful drain (real gateway process)", () => {
  it("stops new calls, lets an active call finish, writes its rows and exits 0", async () => {
    const { baseUrl, exited } = await startGateway(20_000);
    const active = await phoneCall(baseUrl);
    expect(await active.silenceUntil(() => greeted(active), 15_000)).toBe(true);

    gateway?.kill("SIGTERM");
    await vi.waitFor(async () => expect((await readyz(baseUrl)).status).toBe(503), {
      timeout: 5000,
    });
    expect((await readyz(baseUrl)).body).toMatchObject({ draining: true, active_calls: 1 });

    // New browser sessions are refused with a clear message.
    const browser = await browserSession(baseUrl);
    expect(browser.code).toBe(1013);
    expect(browser.messages.find((m) => m.type === "error")).toMatchObject({
      code: "unavailable",
    });

    // New phone calls go to voicemail: the disclosure, then the voicemail prompt.
    const late = await phoneCall(baseUrl);
    expect(await late.silenceUntil(() => late.hasMark((m) => m.endsWith("-line")), 15_000)).toBe(
      true,
    );
    await late.speak(400, 400);
    await late.hangUp();

    // The active call finishes on its own, well before the drain timeout.
    const startedAt = Date.now();
    await active.hangUp();
    const [code] = await exited;
    expect(code).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(10_000);

    const rows = await callRows();
    expect(rows.find((r) => r.provider_call_id === active.callSid)).toMatchObject({
      status: "completed",
      recordings: 1,
    });
    expect(rows.find((r) => r.provider_call_id === late.callSid)).toMatchObject({
      status: "completed",
      outcome: "voicemail",
      voicemail_reason: "draining",
      recordings: 1,
    });
  }, 60_000);

  it("says the goodbye line on a call still open at DRAIN_TIMEOUT_MS, then exits 0", async () => {
    const { baseUrl, exited } = await startGateway(1500);
    const active = await phoneCall(baseUrl);
    expect(await active.silenceUntil(() => greeted(active), 15_000)).toBe(true);
    gateway?.kill("SIGTERM");
    // The caller never hangs up; it keeps the line open with silence.
    const goodbye = await active.silenceUntil(
      () => active.hasMark((m) => m.endsWith("-goodbye")),
      15_000,
    );
    expect(goodbye).toBe(true);
    const [code] = await exited;
    expect(code).toBe(0);
    const rows = await callRows();
    expect(rows.find((r) => r.provider_call_id === active.callSid)).toMatchObject({
      status: "completed",
      recordings: 1,
    });
  }, 60_000);

  it("exits at once on a second signal", async () => {
    const { baseUrl, exited, output } = await startGateway(60_000);
    const active = await phoneCall(baseUrl);
    expect(await active.silenceUntil(() => greeted(active), 15_000)).toBe(true);
    gateway?.kill("SIGTERM");
    await vi.waitFor(async () => expect((await readyz(baseUrl)).status).toBe(503), {
      timeout: 5000,
    });
    const sentAt = Date.now();
    gateway?.kill("SIGTERM");
    const [code] = await exited;
    expect(code).toBe(1);
    expect(Date.now() - sentAt).toBeLessThan(3000);
    expect(output.join("")).toContain("second signal: exiting now");
  }, 60_000);
});
