import { wsMessageSchema } from "@parley/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { makeApp } from "./helpers";

function nextMessage(ws: WebSocket) {
  return new Promise<unknown>((resolve, reject) => {
    ws.once("message", (data) => resolve(JSON.parse(data.toString())));
    ws.once("error", reject);
  });
}

describe("ws /v1/session", () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let ws: WebSocket;

  beforeAll(async () => {
    t = await makeApp("postgres://parley:unused@127.0.0.1:1/parley");
    await t.app.ready();
    ws = await t.app.injectWS("/v1/session");
  });

  afterAll(async () => {
    ws?.terminate();
    await t?.close();
  });

  it("answers ping with pong and serverTime", async () => {
    const before = Date.now();
    const reply = nextMessage(ws);
    ws.send(JSON.stringify({ type: "ping", id: "p1", clientTime: 123 }));
    const msg = wsMessageSchema.parse(await reply);
    expect(msg).toMatchObject({ type: "pong", id: "p1", clientTime: 123 });
    if (msg.type !== "pong") throw new Error("expected pong");
    expect(msg.serverTime).toBeGreaterThanOrEqual(before);
  });

  it.each([
    ["invalid JSON", "{nope", "invalid_json"],
    ["unknown type", JSON.stringify({ type: "hello" }), "invalid_message"],
    ["client-sent pong", JSON.stringify({ type: "pong", serverTime: 1 }), "unsupported_type"],
  ])("answers %s with an error and keeps the socket open", async (_label, payload, code) => {
    const reply = nextMessage(ws);
    ws.send(payload);
    expect(await reply).toMatchObject({ type: "error", code });
    expect(ws.readyState).toBe(ws.OPEN);

    const pong = nextMessage(ws);
    ws.send(JSON.stringify({ type: "ping" }));
    expect(await pong).toMatchObject({ type: "pong" });
  });

  it("rejects binary frames before session.start and keeps the socket open", async () => {
    const reply = nextMessage(ws);
    ws.send(Buffer.from([1, 2, 3]));
    expect(await reply).toMatchObject({ type: "error", code: "session_not_started" });
    expect(ws.readyState).toBe(ws.OPEN);
  });
});
