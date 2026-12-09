CREATE TABLE "messaging_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text DEFAULT 'sendblue' NOT NULL,
	"thread_id" uuid NOT NULL,
	"from_number" text NOT NULL,
	"phone_number" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"challenge_hash" text,
	"expires_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tenant_id" text,
	"created_by_user_id" text NOT NULL,
	CONSTRAINT "messaging_connection_status_check" CHECK ("messaging_connection"."status" in ('pending','connected','disconnected','expired'))
);
--> statement-breakpoint
CREATE TABLE "messaging_delivery" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"invocation_id" text,
	"turn_id" text,
	"direction" text NOT NULL,
	"source_key" text NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"from_number" text NOT NULL,
	"to_number" text NOT NULL,
	"provider_message_id" text,
	"callback_token_hash" text,
	"error_code" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tenant_id" text,
	"created_by_user_id" text NOT NULL,
	CONSTRAINT "messaging_delivery_source_key" UNIQUE("source_key"),
	CONSTRAINT "messaging_delivery_provider_message_key" UNIQUE("provider_message_id"),
	CONSTRAINT "messaging_delivery_direction_check" CHECK ("messaging_delivery"."direction" in ('inbound','outbound')),
	CONSTRAINT "messaging_delivery_status_check" CHECK ("messaging_delivery"."status" in ('pending','sending','sent','delivered','read','failed','unknown','canceled','received')),
	CONSTRAINT "messaging_delivery_attempts_check" CHECK ("messaging_delivery"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "messaging_connection" ADD CONSTRAINT "messaging_connection_thread_id_thread_thread_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."thread"("thread_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_connection" ADD CONSTRAINT "messaging_connection_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_delivery" ADD CONSTRAINT "messaging_delivery_connection_id_messaging_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."messaging_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_delivery" ADD CONSTRAINT "messaging_delivery_thread_id_thread_thread_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."thread"("thread_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_delivery" ADD CONSTRAINT "messaging_delivery_message_id_message_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("message_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_delivery" ADD CONSTRAINT "messaging_delivery_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_connection_active_owner_idx" ON "messaging_connection" USING btree ("created_by_user_id") WHERE "messaging_connection"."status" in ('pending','connected');--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_connection_active_phone_idx" ON "messaging_connection" USING btree ("provider","from_number","phone_number") WHERE "messaging_connection"."status" = 'connected';--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_connection_challenge_idx" ON "messaging_connection" USING btree ("challenge_hash");--> statement-breakpoint
CREATE INDEX "messaging_delivery_status_idx" ON "messaging_delivery" USING btree ("status","created_at","id");--> statement-breakpoint
CREATE INDEX "messaging_delivery_connection_idx" ON "messaging_delivery" USING btree ("connection_id","created_at","id");--> statement-breakpoint
CREATE INDEX "messaging_delivery_thread_turn_idx" ON "messaging_delivery" USING btree ("thread_id","turn_id");