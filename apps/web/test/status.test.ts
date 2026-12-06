import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it, vi } from "vitest";
import { BENCH_REPORTS, gatewayStatus, LOAD_REPORTS, lastCommittedDate } from "../lib/status";
import { config } from "../proxy";

// The public /status page (M6): no login, counts and dates only.

describe("/status", () => {
  it("is public: the proxy's matcher skips /status but still guards dashboard pages", () => {
    const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });
    expect(matches("/status")).toBe(false);
    expect(matches("/login")).toBe(false);
    expect(matches("/calls")).toBe(true);
    expect(matches("/api/talk-token")).toBe(true);
  });

  it("reads readiness, draining and the active call count from the gateway", async () => {
    const ok = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({
          service: "parley-gateway",
          status: "ok",
          draining: false,
          active_calls: 3,
        }),
      );
    expect(await gatewayStatus("http://gw", ok)).toEqual({
      reachable: true,
      ready: true,
      draining: false,
      activeCalls: 3,
    });
    const draining = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { service: "parley-gateway", status: "draining", draining: true, active_calls: 1 },
          { status: 503 },
        ),
      );
    expect(await gatewayStatus("http://gw", draining)).toMatchObject({
      ready: false,
      draining: true,
      activeCalls: 1,
    });
    const down = vi.fn<typeof fetch>().mockRejectedValue(new Error("refused"));
    expect(await gatewayStatus("http://gw", down)).toEqual({
      reachable: false,
      ready: false,
      draining: false,
      activeCalls: null,
    });
    const other = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: "ok" }));
    expect((await gatewayStatus("http://gw", other)).reachable).toBe(false);
  });

  it("dates the last committed bench report from git, and has none for load yet", () => {
    expect(lastCommittedDate(BENCH_REPORTS)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(lastCommittedDate(LOAD_REPORTS, () => "")).toBeNull();
    expect(lastCommittedDate(LOAD_REPORTS, () => "2026-12-20\n")).toBe("2026-12-20");
  });
});
