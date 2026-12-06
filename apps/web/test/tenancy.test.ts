import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAudit } from "@parley/db/audit";
import { createUser, login, resolveSession } from "@parley/db/auth";
import { DEMO_TENANT_ID } from "@parley/db/constants";
import { createAppTestDatabase } from "@parley/db/testing";
import { LocalRecordingStore } from "@parley/recordings";
import { verifyTalkToken } from "@parley/shared/talk-token";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as getBooking } from "../app/api/bookings/[bookingId]/route";
import { GET as getPhone } from "../app/api/calls/[callId]/phone/route";
import { GET as getCall } from "../app/api/calls/[callId]/route";
import { GET as getRecording } from "../app/api/recordings/[callId]/route";
import { POST as webhook } from "../app/api/stripe/webhook/route";
import { GET as talkToken } from "../app/api/talk-token/route";
import { POST as logout } from "../app/logout/route";
import { SESSION_COOKIE } from "../lib/auth";
import { signStripePayload } from "../lib/billing";
import { proxy } from "../proxy";

// Web tenancy (ADR 0010): route handlers run against real Postgres as the app
// role, with real sessions. Another tenant's row is a 404, never a 403.

const PASSWORD = "a long test password";

let db: Awaited<ReturnType<typeof createAppTestDatabase>>;
let dir: string;
let tenantB: string;
const cookies: Record<"ownerA" | "staffA" | "ownerB", string> = {
  ownerA: "",
  staffA: "",
  ownerB: "",
};
const data: Record<"A" | "B", { call: string; booking: string }> = {
  A: { call: "", booking: "" },
  B: { call: "", booking: "" },
};

async function seedTenant(tenant: string, hour: number) {
  const [c] = await db.owner<{ id: string }[]>`
    insert into calls (tenant_id, channel, status, ended_at, caller_phone)
    values (${tenant}, 'phone', 'completed', now(), '+13175550100') returning id`;
  const call = c?.id ?? "";
  await db.owner`insert into turns (call_id, tenant_id, idx, role, text)
                 values (${call}, ${tenant}, 0, 'caller', 'call me at 317-555-0100')`;
  const store = new LocalRecordingStore(dir);
  await store.write(`${call}.wav`, Uint8Array.from([82, 73, 70, 70, 1, 2, 3, 4]));
  await db.owner`insert into recordings (tenant_id, call_id, storage, storage_key, format, duration_ms, bytes)
                 values (${tenant}, ${call}, 'local', ${`${call}.wav`}, 'wav', 1000, 8)`;
  const [b] = await db.owner<{ id: string }[]>`
    insert into bookings (tenant_id, call_id, customer_name, customer_phone, service,
                          start_at, end_at, idempotency_key)
    values (${tenant}, ${call}, 'Sam', '+13175550100', 'haircut',
            ${new Date(Date.UTC(2030, 0, 8, hour))}, ${new Date(Date.UTC(2030, 0, 8, hour, 30))},
            ${randomUUID()}) returning id`;
  return { call, booking: b?.id ?? "" };
}

async function cookieFor(email: string): Promise<string> {
  const result = await login(db.app, email, PASSWORD);
  if (!result.ok) throw new Error(`login failed for ${email}`);
  return `${SESSION_COOKIE}=${result.cookie}`;
}

const req = (path: string, cookie?: string, init: RequestInit = {}) =>
  new Request(`http://127.0.0.1:3100${path}`, {
    ...init,
    headers: { ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) },
  });
const callParams = (callId: string) => ({ params: Promise.resolve({ callId }) });

beforeAll(async () => {
  db = await createAppTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "parley-web-"));
  process.env.DATABASE_URL_APP = db.appUrl;
  process.env.PARLEY_RECORDINGS = "local";
  process.env.RECORDINGS_DIR = dir;
  const [t] = await db.owner<
    { id: string }[]
  >`insert into tenants (name) values ('Shop B') returning id`;
  tenantB = t?.id ?? "";
  data.A = await seedTenant(DEMO_TENANT_ID, 15);
  data.B = await seedTenant(tenantB, 16);
  for (const [tenantId, email, role] of [
    [DEMO_TENANT_ID, "owner.a@example.com", "owner"],
    [DEMO_TENANT_ID, "staff.a@example.com", "staff"],
    [tenantB, "owner.b@example.com", "owner"],
  ] as const) {
    await createUser(db.owner, { tenantId, email, password: PASSWORD, role });
  }
  cookies.ownerA = await cookieFor("owner.a@example.com");
  cookies.staffA = await cookieFor("staff.a@example.com");
  cookies.ownerB = await cookieFor("owner.b@example.com");
});

afterAll(async () => {
  await db?.drop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("a session for tenant A cannot load tenant B's data by id", () => {
  it("call: 404, not 403", async () => {
    const res = await getCall(
      req(`/api/calls/${data.B.call}`, cookies.ownerA),
      callParams(data.B.call),
    );
    expect(res.status).toBe(404);
  });

  it("recording: 404, not 403", async () => {
    const res = await getRecording(
      req(`/api/recordings/${data.B.call}`, cookies.ownerA),
      callParams(data.B.call),
    );
    expect(res.status).toBe(404);
  });

  it("booking: 404, not 403", async () => {
    const res = await getBooking(req(`/api/bookings/${data.B.booking}`, cookies.ownerA), {
      params: Promise.resolve({ bookingId: data.B.booking }),
    });
    expect(res.status).toBe(404);
  });

  it("phone reveal: 404 for another tenant's call", async () => {
    const res = await getPhone(
      req(`/api/calls/${data.B.call}/phone`, cookies.ownerA),
      callParams(data.B.call),
    );
    expect(res.status).toBe(404);
  });

  it("each of those loads for its own tenant (control)", async () => {
    expect((await getCall(req("/", cookies.ownerB), callParams(data.B.call))).status).toBe(200);
    expect((await getRecording(req("/", cookies.ownerB), callParams(data.B.call))).status).toBe(
      200,
    );
    expect(
      (
        await getBooking(req("/", cookies.ownerB), {
          params: Promise.resolve({ bookingId: data.B.booking }),
        })
      ).status,
    ).toBe(200);
  });
});

describe("dashboard routes require a session", () => {
  it("401 without a cookie or with a forged one", async () => {
    expect((await getCall(req("/"), callParams(data.A.call))).status).toBe(401);
    const forged = `${SESSION_COOKIE}=${DEMO_TENANT_ID}.${"x".repeat(43)}`;
    expect((await getCall(req("/", forged), callParams(data.A.call))).status).toBe(401);
    expect((await getRecording(req("/"), callParams(data.A.call))).status).toBe(401);
  });

  it("the proxy sends pages to /login and API calls to a 401 without a session cookie", () => {
    const page = proxy(new NextRequest("http://127.0.0.1:3100/calls?x=1"));
    expect(page.status).toBe(307);
    expect(new URL(page.headers.get("location") ?? "").pathname).toBe("/login");
    expect(new URL(page.headers.get("location") ?? "").searchParams.get("next")).toBe("/calls?x=1");
    expect(proxy(new NextRequest("http://127.0.0.1:3100/api/calls/x")).status).toBe(401);
    const ok = proxy(
      new NextRequest("http://127.0.0.1:3100/calls", {
        headers: { cookie: `${SESSION_COOKIE}=${DEMO_TENANT_ID}.${"x".repeat(43)}` },
      }),
    );
    expect(ok.headers.get("x-middleware-next")).toBe("1");
  });
});

describe("masked display, reveal and audit", () => {
  it("shows phones masked in a call and a booking, and audits the view", async () => {
    const res = await getCall(req("/", cookies.staffA), callParams(data.A.call));
    const body = await res.text();
    expect(body).not.toContain("555-0100");
    expect(body).not.toContain("+13175550100");
    expect(body).toContain("•••• 0100");
    expect(body).toContain("[phone ending 0100]");
    const booking = await getBooking(req("/", cookies.staffA), {
      params: Promise.resolve({ bookingId: data.A.booking }),
    });
    expect(((await booking.json()) as { customerPhone: string }).customerPhone).toBe("•••• 0100");
    const rows = await listAudit(db.app, DEMO_TENANT_ID);
    expect(rows.some((r) => r.action === "call_view" && r.targetId === data.A.call)).toBe(true);
  });

  it("reveals the full number to owners only, with an audit row", async () => {
    const staff = await getPhone(req("/", cookies.staffA), callParams(data.A.call));
    expect(staff.status).toBe(403);
    const owner = await getPhone(req("/", cookies.ownerA), callParams(data.A.call));
    expect(await owner.json()).toEqual({ callerPhone: "+13175550100" });
    const rows = await listAudit(db.app, DEMO_TENANT_ID);
    const reveal = rows.filter((r) => r.action === "phone_reveal");
    expect(reveal).toHaveLength(1);
    expect(reveal[0]?.meta).toEqual({});
  });

  it("serves a recording and audits the play", async () => {
    const res = await getRecording(req("/", cookies.ownerA), callParams(data.A.call));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    const rows = await listAudit(db.app, DEMO_TENANT_ID);
    expect(rows.some((r) => r.action === "recording_play" && r.targetId === data.A.call)).toBe(
      true,
    );
  });
});

describe("logout", () => {
  it("ends the session, clears the cookie and audits it", async () => {
    const cookie = await cookieFor("owner.a@example.com");
    const res = await logout(req("/logout", cookie, { method: "POST" }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login");
    expect(res.headers.get("set-cookie")).toMatch(
      /^parley_session=; Path=\/; Max-Age=0; HttpOnly; SameSite=Lax/,
    );
    expect(await resolveSession(db.app, cookie.split("=")[1])).toBeNull();
    expect((await getCall(req("/", cookie), callParams(data.A.call))).status).toBe(401);
  });
});

describe("Stripe webhook (test mode)", () => {
  const SECRET = "whsec_test_fixture";
  const event = (id: string, status: string, livemode = false, created = 1_800_000_000) =>
    JSON.stringify({
      id,
      type: "customer.subscription.updated",
      livemode,
      created,
      data: { object: { customer: "cus_test_9", status, metadata: { tenant_id: tenantB } } },
    });
  const post = (payload: string, signature: string | null) =>
    webhook(
      new Request("http://127.0.0.1:3100/api/stripe/webhook", {
        method: "POST",
        body: payload,
        headers: signature ? { "stripe-signature": signature } : {},
      }),
    );

  it("is off (404) without STRIPE_WEBHOOK_SECRET", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    expect((await post(event("evt_off", "active"), null)).status).toBe(404);
  });

  it("rejects a bad, missing or stale signature", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const payload = event("evt_bad", "active");
    expect((await post(payload, null)).status).toBe(400);
    expect((await post(payload, signStripePayload(payload, "whsec_other"))).status).toBe(400);
    const stale = signStripePayload(payload, SECRET, Math.floor(Date.now() / 1000) - 3600);
    expect((await post(payload, stale)).status).toBe(400);
    expect((await post(`${payload} `, signStripePayload(payload, SECRET))).status).toBe(400);
  });

  it("applies a signed event once, audits it, and ignores the redelivery", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const payload = event("evt_applied", "active");
    const first = await post(payload, signStripePayload(payload, SECRET));
    expect(await first.json()).toEqual({ received: true, result: "applied" });
    const again = await post(payload, signStripePayload(payload, SECRET));
    expect(await again.json()).toEqual({ received: true, result: "duplicate" });
    const [tenant] = await db.owner<{ plan: string; subscription_status: string }[]>`
      select plan, subscription_status from tenants where id = ${tenantB}`;
    expect(tenant).toEqual({ plan: "pro", subscription_status: "active" });
    const rows = (await listAudit(db.app, tenantB)).filter((r) => r.action === "billing_change");
    expect(rows).toHaveLength(1);
  });

  it("ignores an older event delivered after a newer one (M6)", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const newer = event("evt_newer", "canceled", false, 1_800_000_200);
    const older = event("evt_older", "active", false, 1_800_000_100);
    expect(await (await post(newer, signStripePayload(newer, SECRET))).json()).toEqual({
      received: true,
      result: "applied",
    });
    expect(await (await post(older, signStripePayload(older, SECRET))).json()).toEqual({
      received: true,
      result: "stale",
    });
    const [tenant] = await db.owner<{ subscription_status: string }[]>`
      select subscription_status from tenants where id = ${tenantB}`;
    expect(tenant?.subscription_status).toBe("canceled");
  });

  it("acknowledges but ignores live-mode and unknown events", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    const planOf = async () =>
      (await db.owner<{ plan: string }[]>`select plan from tenants where id = ${tenantB}`)[0]?.plan;
    const before = await planOf();
    const live = event("evt_live", before === "pro" ? "canceled" : "active", true);
    expect(await (await post(live, signStripePayload(live, SECRET))).json()).toEqual({
      received: true,
      result: "ignored",
    });
    expect(await planOf()).toBe(before);
  });
});

describe("/talk token (M6)", () => {
  it("signs the signed-in user's tenant, and refuses without a session", async () => {
    const secret = "t".repeat(40);
    process.env.TALK_TOKEN_SECRET = secret;
    try {
      expect((await talkToken(req("/api/talk-token"))).status).toBe(401);
      const res = await talkToken(req("/api/talk-token", cookies.ownerB));
      const { token } = (await res.json()) as { token: string };
      expect(verifyTalkToken(token, secret)).toBe(tenantB);
    } finally {
      delete process.env.TALK_TOKEN_SECRET;
    }
    const none = await talkToken(req("/api/talk-token", cookies.ownerB));
    expect(await none.json()).toEqual({ token: null });
  });
});
