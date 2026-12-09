ALTER TABLE "bud" ADD COLUMN "cloned_from_bud_id" text;--> statement-breakpoint
ALTER TABLE "bud" ADD COLUMN "created_by_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "bud" ADD COLUMN "listed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "thread_creation_receipt" ADD COLUMN "bud_id" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "created_by_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "forked_from_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_message_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_message_id" uuid;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_llm_call_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_llm_call_id" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_source_checkpoint_id" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_terminal_machine_id" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_terminal_cwd" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "listed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "bud" ADD CONSTRAINT "bud_cloned_from_bud_id_bud_bud_id_fk" FOREIGN KEY ("cloned_from_bud_id") REFERENCES "public"."bud"("bud_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_creation_receipt" ADD CONSTRAINT "thread_creation_receipt_bud_id_bud_bud_id_fk" FOREIGN KEY ("bud_id") REFERENCES "public"."bud"("bud_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_created_by_thread_id_thread_thread_id_fk" FOREIGN KEY ("created_by_thread_id") REFERENCES "public"."thread"("thread_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_forked_from_thread_id_thread_thread_id_fk" FOREIGN KEY ("forked_from_thread_id") REFERENCES "public"."thread"("thread_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_fork_terminal_machine_id_machine_machine_id_fk" FOREIGN KEY ("fork_terminal_machine_id") REFERENCES "public"."machine"("machine_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thread_forked_from_idx" ON "thread" USING btree ("forked_from_thread_id");--> statement-breakpoint
CREATE INDEX "thread_created_by_thread_idx" ON "thread" USING btree ("created_by_thread_id");