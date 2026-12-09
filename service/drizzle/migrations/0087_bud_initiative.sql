CREATE TABLE "initiative_item" (
	"id" text PRIMARY KEY NOT NULL,
	"source_id" text NOT NULL,
	"generation" integer NOT NULL,
	"item_id" text NOT NULL,
	"item_revision" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"previous" jsonb,
	"change" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"baseline" boolean NOT NULL,
	"grant_epoch" integer,
	"decision" text,
	"decision_reason" text,
	"decision_invocation_id" text,
	"reconsider_at" timestamp with time zone,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "initiative_item_owner_key" UNIQUE("id","created_by_user_id"),
	CONSTRAINT "initiative_item_observation_key" UNIQUE("source_id","generation","item_id","item_revision"),
	CONSTRAINT "initiative_item_decision_check" CHECK ("initiative_item"."decision" is null or "initiative_item"."decision" in ('send','skip','defer')),
	CONSTRAINT "initiative_item_change_check" CHECK ("initiative_item"."change" in ('received','created','updated','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "initiative_source" (
	"id" text PRIMARY KEY NOT NULL,
	"automation_id" text NOT NULL,
	"revision" integer NOT NULL,
	"source_key" text NOT NULL,
	"kind" text NOT NULL,
	"connection_id" text,
	"calendar_id" text,
	"grant_epoch" integer,
	"account_email" text,
	"cursor" jsonb,
	"generation" integer DEFAULT 0 NOT NULL,
	"ready" boolean DEFAULT false NOT NULL,
	"next_poll_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_fence" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"last_error" text,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "initiative_source_owner_key" UNIQUE("id","created_by_user_id"),
	CONSTRAINT "initiative_source_revision_key" UNIQUE("automation_id","revision","source_key"),
	CONSTRAINT "initiative_source_kind_check" CHECK ("initiative_source"."kind" in ('gmail','calendar','conversation') and (("initiative_source"."kind" = 'conversation' and "initiative_source"."connection_id" is null and "initiative_source"."calendar_id" is null) or ("initiative_source"."kind" = 'gmail' and "initiative_source"."connection_id" is not null and "initiative_source"."calendar_id" is null) or ("initiative_source"."kind" = 'calendar' and "initiative_source"."connection_id" is not null and "initiative_source"."calendar_id" is not null))),
	CONSTRAINT "initiative_source_lease_check" CHECK (("initiative_source"."lease_owner" is null) = ("initiative_source"."lease_expires_at" is null)),
	CONSTRAINT "initiative_source_counter_check" CHECK ("initiative_source"."generation" >= 0 and "initiative_source"."lease_fence" >= 0 and ("initiative_source"."grant_epoch" is null or "initiative_source"."grant_epoch" >= 0))
);
--> statement-breakpoint
ALTER TABLE "automation_delivery" DROP CONSTRAINT "automation_delivery_trigger_check";--> statement-breakpoint
ALTER TABLE "automation_delivery" ADD COLUMN "initiative_item_id" text;--> statement-breakpoint
ALTER TABLE "automation_delivery" ADD COLUMN "initiative_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "automation" ADD COLUMN "execution_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "initiative_item" ADD CONSTRAINT "initiative_item_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "auth"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "initiative_item" ADD CONSTRAINT "initiative_item_source_fk" FOREIGN KEY ("source_id","created_by_user_id") REFERENCES "public"."initiative_source"("id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "initiative_source" ADD CONSTRAINT "initiative_source_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "auth"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "initiative_source" ADD CONSTRAINT "initiative_source_revision_fk" FOREIGN KEY ("automation_id","revision","created_by_user_id") REFERENCES "public"."automation_revision"("automation_id","revision","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "initiative_item_snapshot_idx" ON "initiative_item" USING btree ("source_id","generation","item_id","created_at");--> statement-breakpoint
CREATE INDEX "initiative_source_due_idx" ON "initiative_source" USING btree ("next_poll_at","lease_expires_at");--> statement-breakpoint
ALTER TABLE "automation_delivery" ADD CONSTRAINT "automation_delivery_initiative_fk" FOREIGN KEY ("initiative_item_id","created_by_user_id") REFERENCES "public"."initiative_item"("id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation" ADD CONSTRAINT "automation_execution_thread_id_thread_thread_id_fk" FOREIGN KEY ("execution_thread_id") REFERENCES "public"."thread"("thread_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_delivery" ADD CONSTRAINT "automation_delivery_initiative_key" UNIQUE("automation_id","revision","initiative_item_id","initiative_attempt");--> statement-breakpoint
ALTER TABLE "automation_delivery" ADD CONSTRAINT "automation_delivery_initiative_attempt_check" CHECK ("automation_delivery"."initiative_attempt" >= 0 and ("automation_delivery"."initiative_item_id" is not null or "automation_delivery"."initiative_attempt" = 0));--> statement-breakpoint
ALTER TABLE "automation_delivery" ADD CONSTRAINT "automation_delivery_trigger_check" CHECK (num_nonnulls("automation_delivery"."domain_event_id", "automation_delivery"."scheduled_for", "automation_delivery"."initiative_item_id") = 1);