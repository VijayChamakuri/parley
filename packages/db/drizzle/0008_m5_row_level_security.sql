-- M5 row-level security (ADR 0010). Hand-written; drizzle-kit cannot express
-- roles, grants, policies or SECURITY DEFINER functions.
--
-- The gateway and the web app connect as parley_app (DATABASE_URL_APP), which
-- cannot bypass RLS. Every tenant-owned table only shows and accepts rows of
-- the tenant set for the current transaction with
-- set_config('app.tenant_id', TENANT_ID, true) (withTenant in tenant.ts).
-- With no tenant set, every tenant table returns zero rows. Migrations, the
-- seed and the operator CLIs keep the owner role (DATABASE_URL).
--
-- Roles are cluster-wide, so the role is created only if it is missing (tests
-- migrate many throwaway databases, sometimes at once). Its password is set
-- by the migrate CLI from POSTGRES_APP_PASSWORD, never in this file.

DO $$
BEGIN
  CREATE ROLE parley_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL;
END
$$;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parley_app' AND (rolsuper OR rolbypassrls)) THEN
    ALTER ROLE parley_app NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;--> statement-breakpoint

GRANT USAGE ON SCHEMA public TO parley_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON tenants TO parley_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON calls, turns, bookings, sms_messages, recordings, sessions TO parley_app;--> statement-breakpoint
-- Users are created by the owner-role CLI (pnpm user:create); the app only reads them.
GRANT SELECT ON users TO parley_app;--> statement-breakpoint
-- Append-only for the app: no UPDATE or DELETE, so the app cannot rewrite history.
GRANT SELECT, INSERT ON audit_log, stripe_events TO parley_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON login_failures TO parley_app;--> statement-breakpoint

-- nullif: after a transaction-local set_config ends, the setting reads as ''
-- on that pooled connection, and ''::uuid would raise instead of matching nothing.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON tenants
  USING (id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE calls ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE calls FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON calls
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE turns ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE turns FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON turns
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE bookings FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON bookings
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE sms_messages ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE sms_messages FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON sms_messages
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE recordings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE recordings FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON recordings
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE users ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE users FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON users
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON sessions
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON audit_log
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON stripe_events
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint

-- Login: the one lookup that must find a user before any tenant is known.
-- Returns only what password verification needs. Runs as the function owner
-- (the migration role), which must be a superuser or have BYPASSRLS, because
-- FORCE ROW LEVEL SECURITY applies to table owners too.
CREATE FUNCTION parley_login_lookup(p_email text)
RETURNS TABLE (id uuid, tenant_id uuid, password_hash text, role user_role)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.tenant_id, u.password_hash, u.role
  FROM public.users u
  WHERE u.email = lower(btrim(p_email))
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION parley_login_lookup(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION parley_login_lookup(text) TO parley_app;--> statement-breakpoint

-- Inbound phone calls: which tenant owns the dialled number. Returns the id only.
CREATE FUNCTION parley_tenant_for_phone(p_phone text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT t.id FROM public.tenants t WHERE t.phone_number = p_phone
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION parley_tenant_for_phone(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION parley_tenant_for_phone(text) TO parley_app;
