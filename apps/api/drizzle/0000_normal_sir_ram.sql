CREATE TYPE "public"."actor_type" AS ENUM('user', 'supplier', 'system', 'bot');--> statement-breakpoint
CREATE TYPE "public"."concession_direction" AS ENUM('given', 'received');--> statement-breakpoint
CREATE TYPE "public"."email_delivery_status" AS ENUM('queued', 'sent', 'delivered', 'bounced', 'complained');--> statement-breakpoint
CREATE TYPE "public"."extraction_status" AS ENUM('pending', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "public"."issue_direction" AS ENUM('lower_is_better', 'higher_is_better');--> statement-breakpoint
CREATE TYPE "public"."key_source" AS ENUM('platform', 'org_byok');--> statement-breakpoint
CREATE TYPE "public"."membership_role" AS ENUM('owner', 'admin', 'member');--> statement-breakpoint
CREATE TYPE "public"."message_role" AS ENUM('buyer', 'supplier', 'bot', 'system');--> statement-breakpoint
CREATE TYPE "public"."negotiation_status" AS ENUM('draft', 'awaiting_supplier', 'active', 'escalated', 'closed');--> statement-breakpoint
CREATE TYPE "public"."outcome_reason" AS ENUM('concluded', 'walked_away', 'expired', 'abandoned');--> statement-breakpoint
CREATE TYPE "public"."rendition_verdict" AS ENUM('passed', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."subscription_status" AS ENUM('trialing', 'active', 'past_due', 'canceled');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"actor_user_id" uuid,
	"actor_supplier_contact_id" uuid,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid,
	"before" jsonb,
	"after" jsonb,
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "concession_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid NOT NULL,
	"round_number" integer NOT NULL,
	"issue_id" uuid NOT NULL,
	"policy_decision_id" uuid NOT NULL,
	"direction" "concession_direction" NOT NULL,
	"from_value" bigint NOT NULL,
	"to_value" bigint NOT NULL,
	"magnitude" bigint NOT NULL,
	"magnitude_bp_of_budget" integer NOT NULL,
	"paired_ask" jsonb,
	"reciprocated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "concession_ledger_magnitude_nonneg_ck" CHECK ("concession_ledger"."magnitude" >= 0)
);
--> statement-breakpoint
CREATE TABLE "extractions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid NOT NULL,
	"source_message_id" uuid NOT NULL,
	"schema_version" integer NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"status" "extraction_status" DEFAULT 'pending' NOT NULL,
	"raw_response" text,
	"payload" jsonb,
	"offered_price_value" bigint,
	"offered_price_scale" smallint,
	"offered_price_currency" char(3),
	"stance" text,
	"asked_question" boolean,
	"error_message" text,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "extractions_id_org_id_key" UNIQUE("id","org_id")
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "membership_role" DEFAULT 'member' NOT NULL,
	"invited_by_user_id" uuid,
	"invited_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_org_id_user_id_key" UNIQUE("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "message_renditions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"policy_decision_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"text" text NOT NULL,
	"verdict" "rendition_verdict" NOT NULL,
	"rejection_reasons" jsonb,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_renditions_policy_decision_id_attempt_key" UNIQUE("policy_decision_id","attempt"),
	CONSTRAINT "message_renditions_attempt_range_ck" CHECK ("message_renditions"."attempt" between 1 and 3)
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "messages_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"role" "message_role" NOT NULL,
	"author_user_id" uuid,
	"author_supplier_contact_id" uuid,
	"content" text NOT NULL,
	"is_pending" boolean DEFAULT false NOT NULL,
	"visible_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_id_org_id_key" UNIQUE("id","org_id"),
	CONSTRAINT "messages_bot_delay_capped_ck" CHECK ("messages"."role" <> 'bot' OR "messages"."visible_at" <= "messages"."created_at" + interval '180 seconds')
);
--> statement-breakpoint
CREATE TABLE "negotiation_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "negotiation_batches_id_org_id_key" UNIQUE("id","org_id")
);
--> statement-breakpoint
CREATE TABLE "negotiation_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid NOT NULL,
	"issue_key" text NOT NULL,
	"value_kind" text NOT NULL,
	"direction" "issue_direction" NOT NULL,
	"unit_code" text,
	"currency" char(3),
	"value_scale" smallint DEFAULT 0 NOT NULL,
	"quoted_value" bigint,
	"target_value" bigint NOT NULL,
	"walk_away_value" bigint NOT NULL,
	"weight_bp" integer NOT NULL,
	"concession_budget" bigint NOT NULL,
	"concession_used" bigint DEFAULT 0 NOT NULL,
	"notes" text,
	"version" integer DEFAULT 1 NOT NULL,
	"is_current" boolean DEFAULT true NOT NULL,
	"superseded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "negotiation_issues_id_org_id_key" UNIQUE("id","org_id"),
	CONSTRAINT "negotiation_issues_negotiation_id_issue_key_version_key" UNIQUE("negotiation_id","issue_key","version"),
	CONSTRAINT "negotiation_issues_weight_bp_range_ck" CHECK ("negotiation_issues"."weight_bp" between 0 and 10000),
	CONSTRAINT "negotiation_issues_value_scale_range_ck" CHECK ("negotiation_issues"."value_scale" between 0 and 8),
	CONSTRAINT "negotiation_issues_concession_budget_nonneg_ck" CHECK ("negotiation_issues"."concession_budget" >= 0),
	CONSTRAINT "negotiation_issues_concession_used_within_budget_ck" CHECK ("negotiation_issues"."concession_used" >= 0 AND "negotiation_issues"."concession_used" <= "negotiation_issues"."concession_budget"),
	CONSTRAINT "negotiation_issues_currency_required_for_money_ck" CHECK ("negotiation_issues"."value_kind" <> 'money' OR "negotiation_issues"."currency" IS NOT NULL),
	CONSTRAINT "negotiation_issues_target_favorable_side_ck" CHECK (("negotiation_issues"."direction" = 'lower_is_better' AND "negotiation_issues"."target_value" <= "negotiation_issues"."walk_away_value")
        OR ("negotiation_issues"."direction" = 'higher_is_better' AND "negotiation_issues"."target_value" >= "negotiation_issues"."walk_away_value"))
);
--> statement-breakpoint
CREATE TABLE "negotiations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"batch_id" uuid,
	"created_by_user_id" uuid NOT NULL,
	"supplier_contact_id" uuid NOT NULL,
	"name" text NOT NULL,
	"item_name" text NOT NULL,
	"item_description" text,
	"supplier_representative_name" text,
	"currency" char(3) NOT NULL,
	"status" "negotiation_status" DEFAULT 'draft' NOT NULL,
	"outcome_reason" "outcome_reason",
	"policy_profile" text DEFAULT 'balanced' NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"planned_rounds" integer NOT NULL,
	"round_number" integer DEFAULT 0 NOT NULL,
	"utility_at_all_floors_bp" integer,
	"pending_message_id" uuid,
	"pending_reply_at" timestamp with time zone,
	"is_demo" boolean DEFAULT false NOT NULL,
	"opened_at" timestamp with time zone,
	"concluded_at" timestamp with time zone,
	"concluded_by_actor_type" "actor_type",
	"concluded_by_user_id" uuid,
	"concluded_by_supplier_contact_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "negotiations_id_org_id_key" UNIQUE("id","org_id"),
	CONSTRAINT "negotiations_currency_length_ck" CHECK (char_length("negotiations"."currency") = 3),
	CONSTRAINT "negotiations_planned_rounds_positive_ck" CHECK ("negotiations"."planned_rounds" > 0),
	CONSTRAINT "negotiations_round_number_nonneg_ck" CHECK ("negotiations"."round_number" >= 0),
	CONSTRAINT "negotiations_no_pending_while_closed_ck" CHECK ("negotiations"."status" <> 'closed' OR "negotiations"."pending_message_id" IS NULL),
	CONSTRAINT "negotiations_outcome_reason_only_when_closed_ck" CHECK (("negotiations"."status" = 'closed') = ("negotiations"."outcome_reason" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"plan_key" text DEFAULT 'free' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_key" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "policy_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid NOT NULL,
	"round_number" integer NOT NULL,
	"trigger_message_id" uuid,
	"extraction_id" uuid,
	"rendered_message_id" uuid,
	"policy_version" text NOT NULL,
	"utility_fn_version" text NOT NULL,
	"move" text NOT NULL,
	"state_snapshot" jsonb NOT NULL,
	"sanctioned_values" jsonb,
	"rationale_code" text NOT NULL,
	"rationale" text NOT NULL,
	"our_package_utility_bp" integer,
	"supplier_package_utility_bp" integer,
	"acceptance_threshold_bp" integer,
	"floor_check_passed" boolean DEFAULT true NOT NULL,
	"floor_check_detail" jsonb,
	"chosen_delay_seconds" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_decisions_id_org_id_key" UNIQUE("id","org_id"),
	CONSTRAINT "policy_decisions_delay_seconds_range_ck" CHECK ("policy_decisions"."chosen_delay_seconds" is null or "policy_decisions"."chosen_delay_seconds" between 0 and 180)
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"plan_key" text NOT NULL,
	"status" "subscription_status" DEFAULT 'trialing' NOT NULL,
	"provider" text NOT NULL,
	"provider_customer_id" text,
	"provider_subscription_id" text,
	"current_period_start" timestamp with time zone,
	"current_period_end" timestamp with time zone,
	"seats" integer DEFAULT 1 NOT NULL,
	"cancel_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_org_id_key" UNIQUE("org_id")
);
--> statement-breakpoint
CREATE TABLE "supplier_access_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid NOT NULL,
	"supplier_contact_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"token_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"reissued_from_id" uuid,
	"code_hash" text NOT NULL,
	"code_expires_at" timestamp with time zone NOT NULL,
	"code_attempts" integer DEFAULT 0 NOT NULL,
	"code_locked_until" timestamp with time zone,
	"code_consumed_at" timestamp with time zone,
	"resend_count" integer DEFAULT 0 NOT NULL,
	"last_resent_at" timestamp with time zone,
	"email_status" "email_delivery_status" DEFAULT 'queued' NOT NULL,
	"email_provider_message_id" text,
	"email_sent_at" timestamp with time zone,
	"email_delivered_at" timestamp with time zone,
	"email_opened_at" timestamp with time zone,
	"first_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_access_tokens_id_org_id_key" UNIQUE("id","org_id"),
	CONSTRAINT "supplier_access_tokens_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "supplier_access_tokens_code_attempts_nonneg_ck" CHECK ("supplier_access_tokens"."code_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "supplier_contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"company_name" text NOT NULL,
	"contact_name" text,
	"email" text NOT NULL,
	"phone" text,
	"first_engaged_at" timestamp with time zone,
	"negotiation_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_contacts_id_org_id_key" UNIQUE("id","org_id"),
	CONSTRAINT "supplier_contacts_org_id_email_key" UNIQUE("org_id","email"),
	CONSTRAINT "supplier_contacts_email_lowercase_ck" CHECK ("supplier_contacts"."email" = lower("supplier_contacts"."email"))
);
--> statement-breakpoint
CREATE TABLE "supplier_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid NOT NULL,
	"supplier_contact_id" uuid NOT NULL,
	"access_token_id" uuid NOT NULL,
	"session_token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_sessions_session_token_hash_key" UNIQUE("session_token_hash")
);
--> statement-breakpoint
CREATE TABLE "usage_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"negotiation_id" uuid,
	"policy_decision_id" uuid,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"cost_currency" char(3) DEFAULT 'USD' NOT NULL,
	"key_source" "key_source" NOT NULL,
	"latency_ms" integer,
	"status" text NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_events_cost_micros_nonneg_ck" CHECK ("usage_events"."cost_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text,
	"email_verified_at" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_key" UNIQUE("email"),
	CONSTRAINT "users_email_lowercase_ck" CHECK ("users"."email" = lower("users"."email"))
);
--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_supplier_contact_id_supplier_contacts_id_fk" FOREIGN KEY ("actor_supplier_contact_id") REFERENCES "public"."supplier_contacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concession_ledger" ADD CONSTRAINT "concession_ledger_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concession_ledger" ADD CONSTRAINT "concession_ledger_negotiation_org_fk" FOREIGN KEY ("negotiation_id","org_id") REFERENCES "public"."negotiations"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concession_ledger" ADD CONSTRAINT "concession_ledger_issue_org_fk" FOREIGN KEY ("issue_id","org_id") REFERENCES "public"."negotiation_issues"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concession_ledger" ADD CONSTRAINT "concession_ledger_policy_decision_org_fk" FOREIGN KEY ("policy_decision_id","org_id") REFERENCES "public"."policy_decisions"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concession_ledger" ADD CONSTRAINT "concession_ledger_reciprocated_by_self_fk" FOREIGN KEY ("reciprocated_by_id") REFERENCES "public"."concession_ledger"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_negotiation_org_fk" FOREIGN KEY ("negotiation_id","org_id") REFERENCES "public"."negotiations"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_source_message_org_fk" FOREIGN KEY ("source_message_id","org_id") REFERENCES "public"."messages"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_invited_by_user_id_users_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_renditions" ADD CONSTRAINT "message_renditions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_renditions" ADD CONSTRAINT "message_renditions_policy_decision_org_fk" FOREIGN KEY ("policy_decision_id","org_id") REFERENCES "public"."policy_decisions"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_negotiation_org_fk" FOREIGN KEY ("negotiation_id","org_id") REFERENCES "public"."negotiations"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_supplier_contact_org_fk" FOREIGN KEY ("author_supplier_contact_id","org_id") REFERENCES "public"."supplier_contacts"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiation_batches" ADD CONSTRAINT "negotiation_batches_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiation_batches" ADD CONSTRAINT "negotiation_batches_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiation_issues" ADD CONSTRAINT "negotiation_issues_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiation_issues" ADD CONSTRAINT "negotiation_issues_negotiation_org_fk" FOREIGN KEY ("negotiation_id","org_id") REFERENCES "public"."negotiations"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiations" ADD CONSTRAINT "negotiations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiations" ADD CONSTRAINT "negotiations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiations" ADD CONSTRAINT "negotiations_concluded_by_user_id_users_id_fk" FOREIGN KEY ("concluded_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiations" ADD CONSTRAINT "negotiations_batch_org_fk" FOREIGN KEY ("batch_id","org_id") REFERENCES "public"."negotiation_batches"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiations" ADD CONSTRAINT "negotiations_supplier_contact_org_fk" FOREIGN KEY ("supplier_contact_id","org_id") REFERENCES "public"."supplier_contacts"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiations" ADD CONSTRAINT "negotiations_concluded_by_supplier_contact_org_fk" FOREIGN KEY ("concluded_by_supplier_contact_id","org_id") REFERENCES "public"."supplier_contacts"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_decisions" ADD CONSTRAINT "policy_decisions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_decisions" ADD CONSTRAINT "policy_decisions_negotiation_org_fk" FOREIGN KEY ("negotiation_id","org_id") REFERENCES "public"."negotiations"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_decisions" ADD CONSTRAINT "policy_decisions_trigger_message_org_fk" FOREIGN KEY ("trigger_message_id","org_id") REFERENCES "public"."messages"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_decisions" ADD CONSTRAINT "policy_decisions_rendered_message_org_fk" FOREIGN KEY ("rendered_message_id","org_id") REFERENCES "public"."messages"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_decisions" ADD CONSTRAINT "policy_decisions_extraction_org_fk" FOREIGN KEY ("extraction_id","org_id") REFERENCES "public"."extractions"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_access_tokens" ADD CONSTRAINT "supplier_access_tokens_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_access_tokens" ADD CONSTRAINT "supplier_access_tokens_negotiation_org_fk" FOREIGN KEY ("negotiation_id","org_id") REFERENCES "public"."negotiations"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_access_tokens" ADD CONSTRAINT "supplier_access_tokens_supplier_contact_org_fk" FOREIGN KEY ("supplier_contact_id","org_id") REFERENCES "public"."supplier_contacts"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_access_tokens" ADD CONSTRAINT "supplier_access_tokens_reissued_from_self_fk" FOREIGN KEY ("reissued_from_id") REFERENCES "public"."supplier_access_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_contacts" ADD CONSTRAINT "supplier_contacts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_sessions" ADD CONSTRAINT "supplier_sessions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_sessions" ADD CONSTRAINT "supplier_sessions_negotiation_org_fk" FOREIGN KEY ("negotiation_id","org_id") REFERENCES "public"."negotiations"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_sessions" ADD CONSTRAINT "supplier_sessions_supplier_contact_org_fk" FOREIGN KEY ("supplier_contact_id","org_id") REFERENCES "public"."supplier_contacts"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_sessions" ADD CONSTRAINT "supplier_sessions_access_token_org_fk" FOREIGN KEY ("access_token_id","org_id") REFERENCES "public"."supplier_access_tokens"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_negotiation_id_negotiations_id_fk" FOREIGN KEY ("negotiation_id") REFERENCES "public"."negotiations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_policy_decision_id_policy_decisions_id_fk" FOREIGN KEY ("policy_decision_id") REFERENCES "public"."policy_decisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_org_id_created_at_idx" ON "audit_log" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_log_target_type_target_id_idx" ON "audit_log" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "concession_ledger_org_id_idx" ON "concession_ledger" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "concession_ledger_negotiation_id_round_number_idx" ON "concession_ledger" USING btree ("negotiation_id","round_number");--> statement-breakpoint
CREATE INDEX "concession_ledger_issue_id_idx" ON "concession_ledger" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "extractions_org_id_idx" ON "extractions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "extractions_negotiation_id_idx" ON "extractions" USING btree ("negotiation_id");--> statement-breakpoint
CREATE INDEX "memberships_org_id_idx" ON "memberships" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "memberships_user_id_idx" ON "memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "message_renditions_org_id_idx" ON "message_renditions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "messages_org_id_idx" ON "messages" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "messages_negotiation_id_visible_at_seq_idx" ON "messages" USING btree ("negotiation_id","visible_at","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_one_pending_bot_message_idx" ON "messages" USING btree ("negotiation_id") WHERE "messages"."role" = 'bot' AND "messages"."is_pending";--> statement-breakpoint
CREATE INDEX "negotiation_batches_org_id_idx" ON "negotiation_batches" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "negotiation_issues_org_id_idx" ON "negotiation_issues" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "negotiation_issues_negotiation_id_idx" ON "negotiation_issues" USING btree ("negotiation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "negotiation_issues_one_current_per_issue_idx" ON "negotiation_issues" USING btree ("negotiation_id","issue_key") WHERE "negotiation_issues"."is_current";--> statement-breakpoint
CREATE INDEX "negotiations_org_id_idx" ON "negotiations" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "negotiations_org_id_status_idx" ON "negotiations" USING btree ("org_id","status");--> statement-breakpoint
CREATE INDEX "policy_decisions_org_id_idx" ON "policy_decisions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "policy_decisions_negotiation_id_round_number_idx" ON "policy_decisions" USING btree ("negotiation_id","round_number");--> statement-breakpoint
CREATE INDEX "supplier_access_tokens_org_id_idx" ON "supplier_access_tokens" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "supplier_access_tokens_negotiation_id_idx" ON "supplier_access_tokens" USING btree ("negotiation_id");--> statement-breakpoint
CREATE INDEX "supplier_contacts_org_id_idx" ON "supplier_contacts" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "supplier_sessions_org_id_idx" ON "supplier_sessions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "supplier_sessions_negotiation_id_idx" ON "supplier_sessions" USING btree ("negotiation_id");--> statement-breakpoint
CREATE INDEX "usage_events_org_id_created_at_idx" ON "usage_events" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "usage_events_negotiation_id_idx" ON "usage_events" USING btree ("negotiation_id");--> statement-breakpoint
CREATE INDEX "usage_events_purpose_idx" ON "usage_events" USING btree ("purpose");