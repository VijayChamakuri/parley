CREATE TYPE "public"."recording_storage" AS ENUM('local', 's3');--> statement-breakpoint
CREATE TABLE "recordings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"storage" "recording_storage" NOT NULL,
	"storage_key" text NOT NULL,
	"format" text NOT NULL,
	"duration_ms" integer NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recordings_call_id_unique" UNIQUE("call_id")
);
--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "provider_call_id" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "caller_phone" text;--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_call_id_tenant_id_calls_fk" FOREIGN KEY ("call_id","tenant_id") REFERENCES "public"."calls"("id","tenant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recordings_tenant_id_idx" ON "recordings" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_provider_call_id_unique" UNIQUE("provider_call_id");--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_caller_phone_e164" CHECK ("calls"."caller_phone" ~ '^\+[1-9][0-9]{7,14}$');