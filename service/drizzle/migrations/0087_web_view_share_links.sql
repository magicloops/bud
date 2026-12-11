CREATE TABLE "proxied_site_guest_session" (
	"guest_session_id" text PRIMARY KEY NOT NULL,
	"share_id" text NOT NULL,
	"proxied_site_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"user_agent_family" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proxied_site_share" (
	"share_id" text PRIMARY KEY NOT NULL,
	"proxied_site_id" text NOT NULL,
	"machine_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"token_hash" text NOT NULL,
	"label" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"max_sessions" integer DEFAULT 1,
	"session_count" integer DEFAULT 0 NOT NULL,
	"data_access_ack" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"suspended_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"first_used_at" timestamp with time zone,
	"first_used_by" text,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "proxied_site_share_max_check" CHECK ("proxied_site_share"."max_sessions" is null or "proxied_site_share"."max_sessions" between 1 and 100),
	CONSTRAINT "proxied_site_share_count_check" CHECK ("proxied_site_share"."session_count" >= 0),
	CONSTRAINT "proxied_site_share_label_check" CHECK (char_length("proxied_site_share"."label") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "proxied_site_share_usage" (
	"share_id" text NOT NULL,
	"day" text NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"created_by_user_id" text NOT NULL,
	CONSTRAINT "proxied_site_share_usage_pk" PRIMARY KEY("share_id","day")
);
--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "while_shared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "proxied_site_guest_session" ADD CONSTRAINT "proxied_site_guest_session_share_fk" FOREIGN KEY ("share_id") REFERENCES "public"."proxied_site_share"("share_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proxied_site_share" ADD CONSTRAINT "proxied_site_share_site_fk" FOREIGN KEY ("proxied_site_id","machine_id","created_by_user_id") REFERENCES "public"."proxied_site"("proxied_site_id","machine_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proxied_site_share_usage" ADD CONSTRAINT "proxied_site_share_usage_share_fk" FOREIGN KEY ("share_id") REFERENCES "public"."proxied_site_share"("share_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "proxied_site_guest_session_token_idx" ON "proxied_site_guest_session" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "proxied_site_guest_session_share_idx" ON "proxied_site_guest_session" USING btree ("share_id");--> statement-breakpoint
CREATE UNIQUE INDEX "proxied_site_share_token_idx" ON "proxied_site_share" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "proxied_site_share_site_idx" ON "proxied_site_share" USING btree ("proxied_site_id","revoked_at");--> statement-breakpoint
CREATE INDEX "proxied_site_share_owner_idx" ON "proxied_site_share" USING btree ("created_by_user_id","created_at");