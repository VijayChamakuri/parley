# ADR 0010 — M5: multi-tenant data safety and compliance

Accepted for M5. Zero spend: no paid services, no real calls, Stripe in test mode only.

## Why

Up to M4 every call, booking and recording belonged to one demo tenant, and the dashboard was open to anyone who could reach 127.0.0.1:3100. Queries filtered by `tenant_id`, but a single missing filter would have shown one business's callers to another. M5 makes it safe to hold more than one business's data. It adds:

- dashboard logins;
- a database that enforces tenant isolation by itself;
- PII redaction;
- an audit log;
- retention and deletion;
- a per-tenant recording disclosure;
- billing in Stripe test mode.

## Decisions

### Sessions: scrypt and server-side sessions, not an auth library

- **Passwords:** `node:crypto` scrypt (N=16384, r=8, p=1, 64-byte key, 16-byte random salt), stored as `scrypt$N$r$p$salt$hash`. Verification uses `timingSafeEqual`. An unknown email still runs one scrypt against a decoy hash, so a miss costs the same time as a wrong password.
- **Sessions:** a 32-byte random token. The cookie carries `TENANT_ID.TOKEN`; the `sessions` table stores only the token's SHA-256. A copy of the table cannot be replayed, and the tenant part only picks which tenant's rows to search (a swapped tenant finds nothing).
- **Cookie:** `parley_session`, httpOnly, SameSite=Lax, Secure when `NODE_ENV=production`, expiring with the session after 12 hours.
- **Rate limit:** 5 failed logins per email per 15 minutes, counted in `login_failures` by a SHA-256 of the lowercased email. The 6th attempt is refused without checking the password. A success clears the count.
- **Enforcement:**
  - The Next.js 16 proxy (`apps/web/proxy.ts`, the renamed middleware) sends requests without a well-formed session cookie to `/login`, or answers 401 for `/api/*`.
  - The proxy never touches the database, so it is only the first gate. Every page calls `requirePageSession` or `requireOwnerPage`, and every route handler calls `sessionFromRequest`, which checks the session against Postgres.
  - Server actions re-check the session themselves.
- **Exempt routes:** `/login` and the Stripe webhook, which authenticates by signature.
- **Why no library:** the needs are small (email and password, two roles, one cookie) and a hand-rolled version is about 200 lines with tests. An auth framework would add a dependency surface and its own session model, still tied to the same tables. SSO and OAuth are out of scope.
- **Users:** created by `pnpm user:create`, which reads the password from stdin (a hidden prompt or a pipe), never from argv. The seed creates `owner@demo-barbershop.test` only when `DEMO_OWNER_PASSWORD` is set, and refuses a value shorter than 12 characters.

### Row-level security: an app role plus `set_config`

- **App role:** migration 0008 creates `parley_app` (LOGIN, NOSUPERUSER, NOBYPASSRLS). The gateway and the web app connect as it with `DATABASE_URL_APP`. Migrations, the seed and the operator CLIs (`retention:run`, `user:create`, `bench:report`, `measure:*`) keep the owner URL, `DATABASE_URL`.
- **Policies:**
  - **Tables:** every tenant table has RLS enabled and forced, with one policy for USING and WITH CHECK. The tenant tables are calls, turns, bookings, sms_messages, recordings, users, sessions, audit_log and stripe_events, plus tenants keyed on `id`.
  - **Policy:** `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`.
  - **Why nullif:** after a transaction-local `set_config` ends, the setting reads as an empty string on that pooled connection, and `''::uuid` would raise instead of matching nothing.
  - **No tenant set:** every tenant table returns zero rows.
- **withTenant:** `withTenant(db, tenantId, fn)` (drizzle) and `withTenantSql(sql, tenantId, fn)` (postgres.js) open a transaction, call `set_config('app.tenant_id', id, true)`, and run `fn`. Every runtime query goes through one of them. Queries keep their own `tenant_id` filters too, so RLS is the backstop, not the only check.
- **Grants, least privilege:**

  | Table | parley_app can |
  | --- | --- |
  | tenants | SELECT, INSERT, UPDATE (simulator tenants, billing state) |
  | calls, turns, bookings, sms_messages, recordings, sessions | SELECT, INSERT, UPDATE, DELETE |
  | users | SELECT (users are created by the owner-role CLI) |
  | audit_log, stripe_events | SELECT, INSERT only (append-only) |
  | login_failures | SELECT, INSERT, DELETE (not tenant-owned: an unknown email has no tenant) |

- **The role is cluster-wide.** It is created only if it is missing, tolerating parallel test databases. Its password is set by `pnpm db:migrate` from `POSTGRES_APP_PASSWORD`, never in SQL. The dev default is `parley_app_dev`, a local default, not a secret.
- **Per call:**
  - **Simulator calls:** they keep their isolated tenants. Inserting the tenant row itself passes the policy, because `app.tenant_id` is set to the new id.
  - **Phone calls:** each belongs to the tenant whose `tenants.phone_number` matches the dialled number (Twilio's `To`). The voice webhook resolves it, and the stream token signs it.
  - **Unknown numbers and the browser demo:** they use the demo tenant.
  - **Old tokens:** a token without a tenant has the same MAC as before, so the Python simulator's tokens still verify.

### SECURITY DEFINER lookups

Two reads must happen before any tenant is known:

- **`parley_login_lookup(email)`:** returns only id, tenant_id, password_hash and role.
- **`parley_tenant_for_phone(phone)`:** returns only the tenant id.

Both are owned by the migration role, have `search_path` pinned, `EXECUTE` revoked from PUBLIC and granted to `parley_app`. Because RLS is forced, the owning role must be a superuser or have BYPASSRLS. That holds for the Docker and CI `parley` user; a hosted database needs the same, which is written down here for M6. The session check needs no definer function: the cookie names the tenant, and the lookup runs under that tenant's policy.

### What is redacted where, and why

`redactPii` in `packages/shared/src/redact.ts` masks:

- card numbers: 13 to 19 digits that pass Luhn;
- US SSNs: 3-2-4 digits, skipping ranges that are never issued;
- emails;
- phone numbers, keeping the last 4 digits.

Table-driven tests cover false positives: times, prices, dates, UUIDs, Luhn-invalid digit runs.

| Where | What is masked | Why |
| --- | --- | --- |
| Gateway logs (`redactString`) | everything above | Logs leave the database's access control. |
| Stored turn text | card numbers and SSNs only | Never needed. Phones, names and emails stay because booking and the confirmation text use them. |
| `bookings`, `sms_messages`, `calls.caller_phone` | nothing | They are the business record; access is limited by RLS and login instead. |
| Dashboard lists and API responses | phones as `•••• 0100`; transcripts and text bodies through `redactPii` | Staff see what they need to run the shop. |
| Call page, owners only | the caller's full number after "Show full number" | Every reveal writes a `phone_reveal` audit row. |
| Audit `meta` | refuses any value `redactPii` would change | Counts and codes only. |

### Audit log

- **Columns:** `audit_log` (id, tenant_id, user_id nullable, action, target_type, target_id, at, meta).
- **Actions:** login_success, login_failure (known users only), logout, call_view, recording_play (one per play, not per range request), phone_reveal, call_delete, retention_purge (one per tenant per run, with counts) and billing_change.
- **Read-only history:** the app role cannot UPDATE or DELETE rows, which the isolation suite tests.
- **Audit page:** owners see their tenant's latest 200 rows.

### Retention and deletion

- **Setting:** `tenants.retention_days` (default 30, minimum 1).
- **`pnpm retention:run [--dry-run]`:** runs as the owner role, because it lists every tenant. For each tenant, inside `withTenantSql`, it deletes:
  - calls that started before the cutoff, with their turns, recording rows and files, and the texts for their bookings;
  - bookings that ended before the cutoff, with their texts.

  Bookings of deleted calls that are still upcoming stay, unlinked. One audit row per tenant records the counts.
- **Files:** they are deleted after the rows commit, and a failure is counted and makes the command exit 1. A dry run changes nothing.
- **Owner delete:** owners can delete a single call from its page after a confirm step. The same code path runs, and it writes a `call_delete` audit row.
- **Policy:** see [docs/retention.md](../retention.md).

### Consent

- **Disclosure text:** `tenants.disclosure_text` (non-empty, default "Hi, thanks for calling. This call may be recorded.") is played before the greeting on every phone call.
- **Before the disclosure:** caller audio that arrives before the disclosure's first frame is neither sent to ASR nor written to the recording. The media handler and the call session both enforce this, and a test fails if either check is removed.
- **disclosed_at:** `calls.disclosed_at` is set when the disclosure's playback mark returns, that is, when the caller has heard it.
- **Browser demo sessions:** they have no disclosure. They are the signed-in user talking to their own agent, and they write no recording.
- **Notes:** see [docs/consent.md](../consent.md).

### Billing: Stripe test mode only

- **Providers:**
  - **Fake:** `BillingProvider` has a fake, the default with empty Stripe variables, used by tests and CI. Its checkout is a local page that applies a subscription change through the same code as the webhook.
  - **Stripe:** a Stripe Checkout provider over the REST API with an injectable `fetch`.
- **Guard:** `billingMode` accepts only a key starting with `sk_test_`, plus `STRIPE_PRICE_ID_PRO`. `next.config.ts` refuses to start with any other key, live keys included, and the provider refuses again at runtime. Errors name the variable, never its value. Events with `livemode: true` are ignored.
- **Webhook (`/api/stripe/webhook`):**
  - **When it is on:** only when `STRIPE_WEBHOOK_SECRET` is set.
  - **Signature:** it verifies `Stripe-Signature` (HMAC-SHA256 of `t.payload`, constant-time, 5-minute tolerance).
  - **Tenant:** taken from `client_reference_id` or the subscription's `metadata.tenant_id`, both set by Parley's checkout.
  - **Idempotence:** each event id is stored in `stripe_events` in the same transaction as the change, so a redelivery is a no-op.
  - **Audit:** each change writes a `billing_change` row.
- **Plan:** pro while the subscription is active or trialing, free otherwise.
- **Usage:** call minutes per tenant per month (each finished call rounded up) are shown on the Billing page and not reported to Stripe.

## Not done in M5

- **Browser demo sessions:** the gateway's `/v1/session` WebSocket (the browser demo at `/talk`) still runs as the demo tenant. The `/talk` page requires a login, but the gateway does not yet check which tenant the browser user belongs to. It listens on 127.0.0.1 only, as before.
- **Unknown dialled numbers:** a phone call to a number no tenant owns falls back to the demo tenant and logs a warning. A pilot deployment should reject it instead (M6).
- **Audit log:** it has no retention limit of its own.
- **No users UI:** there is no in-dashboard user management or password reset; use `pnpm user:create`.
- **Latency:** this round changes nothing. It remains an open risk ([ADR 0012](0012-latency-round-3.md)).
