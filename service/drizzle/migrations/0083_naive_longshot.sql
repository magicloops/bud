ALTER TABLE "terminal_session" ADD COLUMN "lost_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "terminal_session" ADD COLUMN "lost_reason" text;