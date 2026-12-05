CREATE TYPE "public"."eot_trigger" AS ENUM('speech_final', 'silence_timer', 'utterance_end');--> statement-breakpoint
CREATE TYPE "public"."turn_end_reason" AS ENUM('completed', 'barge_in', 'superseded', 'provider_error', 'call_ended');--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "end_reason" "turn_end_reason";--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "eot_trigger" "eot_trigger";--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_interrupted_matches_end_reason" CHECK ("turns"."end_reason" is null or "turns"."interrupted" = ("turns"."end_reason" = 'barge_in'));