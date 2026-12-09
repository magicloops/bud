-- A command row can name a thread that was hard-deleted before this key existed.
UPDATE "terminal_command" SET "thread_id" = NULL
  WHERE "thread_id" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "thread" WHERE "thread"."thread_id" = "terminal_command"."thread_id");--> statement-breakpoint
ALTER TABLE "terminal_command" ADD CONSTRAINT "terminal_command_thread_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."thread"("thread_id") ON DELETE set null ON UPDATE no action;
