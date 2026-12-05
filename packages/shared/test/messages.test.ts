import { describe, expect, it } from "vitest";
import { parseWsMessage, serializeWsMessage, type WsMessage, wsMessageSchema } from "../src";

describe("ws message schema", () => {
  const samples: WsMessage[] = [
    { type: "ping" },
    { type: "ping", id: "abc", clientTime: 1_700_000_000_000 },
    { type: "pong", id: "abc", clientTime: 1, serverTime: 2 },
    { type: "error", code: "invalid_message", message: "nope" },
  ];

  it.each(samples)("round-trips $type", (message) => {
    const parsed = parseWsMessage(serializeWsMessage(message));
    expect(parsed).toEqual({ ok: true, message });
  });

  it("rejects non-JSON", () => {
    expect(parseWsMessage("not json")).toMatchObject({ ok: false, code: "invalid_json" });
  });

  it.each([
    ["unknown type", { type: "hello" }],
    ["missing type", { id: "x" }],
    ["not an object", 42],
    ["pong without serverTime", { type: "pong" }],
    ["error with unknown code", { type: "error", code: "boom", message: "x" }],
    ["ping with wrong field type", { type: "ping", clientTime: "soon" }],
  ])("rejects %s", (_label, value) => {
    expect(parseWsMessage(JSON.stringify(value))).toMatchObject({
      ok: false,
      code: "invalid_message",
    });
  });

  it("refuses to serialize an invalid message", () => {
    expect(() => serializeWsMessage({ type: "pong" } as unknown as WsMessage)).toThrow();
  });

  it("strips unknown keys", () => {
    expect(wsMessageSchema.parse({ type: "ping", extra: true })).toEqual({ type: "ping" });
  });
});
