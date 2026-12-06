import { afterEach, describe, expect, it } from "vitest";
import { makeApp } from "./helpers";

// Nothing listens on port 1, so connections are refused right away.
const UNREACHABLE_DB = "postgres://parley:unused@127.0.0.1:1/parley";

describe("http endpoints", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("GET /healthz returns 200 even without a database", async () => {
    const t = await makeApp(UNREACHABLE_DB);
    close = t.close;
    const res = await t.app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ service: "parley-gateway", status: "ok" });
  });

  it("GET /readyz returns 200 when the database is up", async () => {
    const t = await makeApp();
    close = t.close;
    const res = await t.app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      service: "parley-gateway",
      status: "ok",
      database: "ok",
      bench: false,
      calendar_date: null,
      draining: false,
      active_calls: 0,
      max_concurrent_calls: 20,
    });
  });

  it("GET /readyz returns 503 when the database is unreachable", async () => {
    const t = await makeApp(UNREACHABLE_DB);
    close = t.close;
    const res = await t.app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      service: "parley-gateway",
      status: "unavailable",
      database: "unreachable",
      draining: false,
      active_calls: 0,
      max_concurrent_calls: 20,
    });
    expect(res.body).not.toContain("unused");
  });

  it("GET /readyz returns 503 with draining: true while the gateway drains (M6)", async () => {
    const t = await makeApp();
    close = t.close;
    t.app.lifecycle.draining = true;
    const res = await t.app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: "draining", draining: true, active_calls: 0 });
  });

  it("allows the web origin via CORS", async () => {
    const t = await makeApp(UNREACHABLE_DB);
    close = t.close;
    const res = await t.app.inject({
      method: "GET",
      url: "/healthz",
      headers: { origin: "http://localhost:3100" },
    });
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3100");
  });
});
