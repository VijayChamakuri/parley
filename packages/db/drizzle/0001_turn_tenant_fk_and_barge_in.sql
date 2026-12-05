ALTER TABLE "turns" DROP CONSTRAINT "turns_call_id_calls_id_fk";
--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "providers" jsonb;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "t_barge_in_start" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "t_playback_stop" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_id_tenant_id_unique" UNIQUE("id","tenant_id");--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_call_id_tenant_id_calls_fk" FOREIGN KEY ("call_id","tenant_id") REFERENCES "public"."calls"("id","tenant_id") ON DELETE cascade ON UPDATE no action;
