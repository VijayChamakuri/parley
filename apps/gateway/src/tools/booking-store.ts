import { randomUUID } from "node:crypto";
import { and, type Db, eq, gt, lt, schema, type Tx, withTenant } from "@parley/db";
import {
  type BusinessConfig,
  businessConfigSchema,
  DEMO_TIME_ZONE,
  PHONE_RECORDING_NOTICE,
} from "@parley/shared";

// Bookings and SMS records, always scoped to one tenant. The Postgres store
// relies on the database for correctness: the exclusion constraint rejects
// overlapping confirmed bookings and the (tenant_id, idempotency_key) unique
// index makes retries return the original booking. Every query runs in
// withTenant (row-level security, ADR 0010).

export interface TenantProfile {
  id: string;
  name: string;
  timeZone: string;
  /** Null if the tenant has no valid hours and services yet. */
  config: BusinessConfig | null;
  /** Played before the greeting on phone calls (tenants.disclosure_text). */
  disclosureText: string;
  /** Where transfer_to_human sends the caller (M6); null means voicemail instead. */
  transferPhone?: string | null;
}

export interface Booking {
  id: string;
  tenantId: string;
  callId: string | null;
  customerName: string;
  customerPhone: string;
  service: string;
  startAt: Date;
  endAt: Date;
  status: "confirmed" | "cancelled";
}

export type NewBooking = Omit<Booking, "id" | "status"> & { idempotencyKey: string };

export type CreateResult =
  | { kind: "created"; booking: Booking }
  | { kind: "existing"; booking: Booking }
  | { kind: "slot_taken" };

export interface NewSms {
  tenantId: string;
  bookingId: string;
  toPhone: string;
  body: string;
  status: "sent" | "failed";
  provider: string;
  providerMessageId: string | null;
  error: string | null;
}

export interface BookingStore {
  getTenant(tenantId: string): Promise<TenantProfile | null>;
  /** Confirmed bookings overlapping [from, to). */
  confirmedBetween(tenantId: string, from: Date, to: Date): Promise<Booking[]>;
  createBooking(booking: NewBooking): Promise<CreateResult>;
  getBooking(tenantId: string, bookingId: string): Promise<Booking | null>;
  /** True if a sent confirmation exists for the booking. */
  smsSent(tenantId: string, bookingId: string): Promise<boolean>;
  recordSms(sms: NewSms): Promise<void>;
}

/** Postgres error code from a raw or drizzle-wrapped error. */
function pgCode(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code ?? e.cause?.code;
}

const bookingColumns = {
  id: schema.bookings.id,
  tenantId: schema.bookings.tenantId,
  callId: schema.bookings.callId,
  customerName: schema.bookings.customerName,
  customerPhone: schema.bookings.customerPhone,
  service: schema.bookings.service,
  startAt: schema.bookings.startAt,
  endAt: schema.bookings.endAt,
  status: schema.bookings.status,
};

export class PgBookingStore implements BookingStore {
  constructor(private readonly db: Db) {}

  async getTenant(tenantId: string): Promise<TenantProfile | null> {
    const [row] = await withTenant(this.db, tenantId, (tx) =>
      tx.select().from(schema.tenants).where(eq(schema.tenants.id, tenantId)),
    );
    if (!row) return null;
    const config = businessConfigSchema.safeParse(row.businessConfig);
    return {
      id: row.id,
      name: row.name,
      timeZone: row.timezone,
      config: config.success ? config.data : null,
      disclosureText: row.disclosureText,
      transferPhone: row.transferPhone,
    };
  }

  async confirmedBetween(tenantId: string, from: Date, to: Date): Promise<Booking[]> {
    return withTenant(this.db, tenantId, (tx) =>
      tx
        .select(bookingColumns)
        .from(schema.bookings)
        .where(
          and(
            eq(schema.bookings.tenantId, tenantId),
            eq(schema.bookings.status, "confirmed"),
            lt(schema.bookings.startAt, to),
            gt(schema.bookings.endAt, from),
          ),
        ),
    );
  }

  async createBooking(b: NewBooking): Promise<CreateResult> {
    const existing = await withTenant(this.db, b.tenantId, (tx) =>
      this.byKey(tx, b.tenantId, b.idempotencyKey),
    );
    if (existing) return { kind: "existing", booking: existing };
    try {
      const [row] = await withTenant(this.db, b.tenantId, (tx) =>
        tx
          .insert(schema.bookings)
          .values({ ...b, status: "confirmed" })
          .onConflictDoNothing({
            target: [schema.bookings.tenantId, schema.bookings.idempotencyKey],
          })
          .returning(bookingColumns),
      );
      if (row) return { kind: "created", booking: row };
      // Lost a race with an identical request.
      const raced = await withTenant(this.db, b.tenantId, (tx) =>
        this.byKey(tx, b.tenantId, b.idempotencyKey),
      );
      if (raced) return { kind: "existing", booking: raced };
      throw new Error("booking insert returned nothing");
    } catch (error) {
      if (pgCode(error) === "23P01") return { kind: "slot_taken" };
      throw error;
    }
  }

  async getBooking(tenantId: string, bookingId: string): Promise<Booking | null> {
    const [row] = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select(bookingColumns)
        .from(schema.bookings)
        .where(and(eq(schema.bookings.tenantId, tenantId), eq(schema.bookings.id, bookingId))),
    );
    return row ?? null;
  }

  async smsSent(tenantId: string, bookingId: string): Promise<boolean> {
    const rows = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select({ id: schema.smsMessages.id })
        .from(schema.smsMessages)
        .where(
          and(
            eq(schema.smsMessages.tenantId, tenantId),
            eq(schema.smsMessages.bookingId, bookingId),
            eq(schema.smsMessages.status, "sent"),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }

  async recordSms(sms: NewSms): Promise<void> {
    await withTenant(this.db, sms.tenantId, (tx) => tx.insert(schema.smsMessages).values(sms));
  }

  private async byKey(tx: Tx, tenantId: string, key: string): Promise<Booking | null> {
    const [row] = await tx
      .select(bookingColumns)
      .from(schema.bookings)
      .where(and(eq(schema.bookings.tenantId, tenantId), eq(schema.bookings.idempotencyKey, key)));
    return row ?? null;
  }
}

/** In-memory store with the same rules, for fast tests. */
export class MemoryBookingStore implements BookingStore {
  readonly bookings: (Booking & { idempotencyKey: string })[] = [];
  readonly sms: (NewSms & { id: string })[] = [];
  readonly tenants = new Map<string, TenantProfile>();

  constructor(tenants: TenantProfile[] = []) {
    for (const t of tenants) this.tenants.set(t.id, t);
  }

  async getTenant(tenantId: string): Promise<TenantProfile | null> {
    return this.tenants.get(tenantId) ?? null;
  }

  async confirmedBetween(tenantId: string, from: Date, to: Date): Promise<Booking[]> {
    return this.bookings.filter(
      (b) =>
        b.tenantId === tenantId && b.status === "confirmed" && b.startAt < to && b.endAt > from,
    );
  }

  async createBooking(b: NewBooking): Promise<CreateResult> {
    const existing = this.bookings.find(
      (x) => x.tenantId === b.tenantId && x.idempotencyKey === b.idempotencyKey,
    );
    if (existing) return { kind: "existing", booking: existing };
    if ((await this.confirmedBetween(b.tenantId, b.startAt, b.endAt)).length > 0) {
      return { kind: "slot_taken" };
    }
    const booking = { ...b, id: randomUUID(), status: "confirmed" as const };
    this.bookings.push(booking);
    return { kind: "created", booking };
  }

  async getBooking(tenantId: string, bookingId: string): Promise<Booking | null> {
    return this.bookings.find((b) => b.tenantId === tenantId && b.id === bookingId) ?? null;
  }

  async smsSent(tenantId: string, bookingId: string): Promise<boolean> {
    return this.sms.some(
      (s) => s.tenantId === tenantId && s.bookingId === bookingId && s.status === "sent",
    );
  }

  async recordSms(sms: NewSms): Promise<void> {
    this.sms.push({ ...sms, id: randomUUID() });
  }
}

/** A tenant profile with the demo defaults, for tests. */
export function demoTenant(id: string, config: BusinessConfig): TenantProfile {
  return {
    id,
    name: "Demo Barbershop",
    timeZone: DEMO_TIME_ZONE,
    config,
    disclosureText: PHONE_RECORDING_NOTICE,
  };
}
