import { randomBytes } from "node:crypto";
import { type ServerMessage, wsMessageSchema } from "@parley/shared";
import { createTalkToken } from "@parley/shared/talk-token";
import { afterEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { makeApp } from "./helpers";
import { waitFor } from "./voice-helpers";

// The /talk browser session's tenant (M6): the web app signs a short-lived
// token for the signed-in user's tenant, and the gateway runs the call as it.

const UNREACHABLE_DB = "postgres://parley:unused@127.0.0.1:1/parley";
const SECRET = randomBytes(32).toString("hex");
const TENANT_B = "8b9c3a2e-5d1f-4e6a-9c7b-0a1b2c3d4e5f";
const START = {
  type: "session.start",
  audio: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
} as const;

let t: Awaited<ReturnType<typeof makeApp>> | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function open(env: Record<string, string>) {
  t = await makeApp(UNREACHABLE_DB, {}, env);
  await t.app.ready();
  const ws = await t.app.injectWS("/v1/session");
  const json: ServerMessage[] = [];
  const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
  ws.on("message", (data, binary) => {
    if (!binary) json.push(wsMessageSchema.parse(JSON.parse(data.toString())) as ServerMessage);
  });
  return { ws, json, closed, app: t.app, store: t.store };
}

const errors = (json: ServerMessage[]) => json.flatMap((m) => (m.type === "error" ? [m.code] : []));

describe("browser /talk sessions run as the signed-in user's tenant", () => {
  it("uses the tenant in a valid token", async () => {
    const s = await open({ TALK_TOKEN_SECRET: SECRET });
    s.ws.send(JSON.stringify({ ...START, token: createTalkToken(TENANT_B, SECRET) }));
    await waitFor(() => s.json.some((m) => m.type === "session.ready"), { label: "ready" });
    expect([...s.store.calls.values()].map((c) => c.tenantId)).toEqual([TENANT_B]);
    (s.ws as WebSocket).terminate();
  });

  it.each([
    ["no token", undefined],
    ["a token signed with another secret", createTalkToken(TENANT_B, "x".repeat(40))],
    ["an expired token", createTalkToken(TENANT_B, SECRET, Date.now() - 120_000)],
    ["garbage", "not-a-token"],
  ])("refuses %s when TALK_TOKEN_SECRET is set", async (_label, token) => {
    const s = await open({ TALK_TOKEN_SECRET: SECRET });
    s.ws.send(JSON.stringify(token ? { ...START, token } : START));
    expect(await s.closed).toBe(1008);
    expect(errors(s.json)).toEqual(["unauthorized"]);
    expect(s.store.calls.size).toBe(0);
  });

  it("refuses every browser session in production without TALK_TOKEN_SECRET", async () => {
    const s = await open({ PARLEY_ENV: "production" });
    s.ws.send(JSON.stringify(START));
    expect(await s.closed).toBe(1008);
    expect(errors(s.json)).toEqual(["unauthorized"]);
  });

  it("is refused with a clear message while the gateway drains", async () => {
    const s = await open({ TALK_TOKEN_SECRET: SECRET });
    s.app.lifecycle.draining = true;
    s.ws.send(JSON.stringify({ ...START, token: createTalkToken(TENANT_B, SECRET) }));
    expect(await s.closed).toBe(1013);
    const message = s.json.find((m) => m.type === "error");
    expect(message).toMatchObject({ code: "unavailable" });
    expect(message?.type === "error" && message.message).toMatch(/shutting down/);
    expect(s.store.calls.size).toBe(0);
  });
});
