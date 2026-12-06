CREATE TYPE "public"."voicemail_reason" AS ENUM('requested', 'no_transfer_number', 'over_capacity', 'draining', 'failure');--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'call_transfer';--> statement-breakpoint
ALTER TYPE "public"."call_outcome" ADD VALUE 'transferred';--> statement-breakpoint
ALTER TYPE "public"."call_outcome" ADD VALUE 'voicemail';--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "voicemail_reason" "voicemail_reason";--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "transfer_to_last4" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "failure_stage" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "failure_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "stripe_events" ADD COLUMN "event_created_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "subscription_event_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "transfer_phone" text;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_transfer_to_last4" CHECK ("calls"."transfer_to_last4" ~ '^[0-9]{4}$');--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_failure_stage" CHECK ("calls"."failure_stage" in ('asr', 'tts', 'llm'));--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_transfer_phone_e164" CHECK ("tenants"."transfer_phone" ~ '^\+[1-9][0-9]{7,14}$');--> statement-breakpoint
-- Hand-written (M6, ADR 0011), before this migration is applied anywhere.
-- Scheduled retention runs inside the gateway as parley_app, which cannot see
-- other tenants' rows. This lists tenant ids only; each tenant's purge then
-- runs under that tenant's row-level security, like any other query.
CREATE FUNCTION parley_tenant_ids()
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT t.id FROM public.tenants t ORDER BY t.created_at, t.id
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION parley_tenant_ids() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION parley_tenant_ids() TO parley_app;
