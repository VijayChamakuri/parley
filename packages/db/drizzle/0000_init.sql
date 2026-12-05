CREATE TYPE "public"."call_channel" AS ENUM('browser', 'phone', 'sim');--> statement-breakpoint
CREATE TYPE "public"."call_status" AS ENUM('in_progress', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."turn_role" AS ENUM('caller', 'agent');--> statement-breakpoint
CREATE TABLE "calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"channel" "call_channel" NOT NULL,
	"status" "call_status" DEFAULT 'in_progress' NOT NULL,
	"started_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "turns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"call_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"idx" integer NOT NULL,
	"role" "turn_role" NOT NULL,
	"text" text,
	"t_speech_end" timestamp (3) with time zone,
	"t_asr_final" timestamp (3) with time zone,
	"t_llm_first_token" timestamp (3) with time zone,
	"t_tts_first_byte" timestamp (3) with time zone,
	"t_playback_start" timestamp (3) with time zone,
	"interrupted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calls_tenant_id_idx" ON "calls" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "turns_tenant_id_idx" ON "turns" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "turns_call_id_idx" ON "turns" USING btree ("call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "turns_call_id_idx_unique" ON "turns" USING btree ("call_id","idx");