ALTER TABLE "negotiations" ADD COLUMN "escalated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "negotiations" ADD COLUMN "escalation_reason" text;--> statement-breakpoint
ALTER TABLE "negotiations" ADD COLUMN "escalation_detail" jsonb;--> statement-breakpoint
CREATE INDEX "negotiations_org_id_escalated_idx" ON "negotiations" USING btree ("org_id","escalated_at") WHERE "negotiations"."escalated_at" is not null;