CREATE TABLE "bud_commit_hold" (
	"thread_id" uuid NOT NULL,
	"commit" text NOT NULL,
	"bud_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bud_commit_hold_thread_id_commit_pk" PRIMARY KEY("thread_id","commit")
);
--> statement-breakpoint
ALTER TABLE "bud_machine" ADD COLUMN "mirror" jsonb;--> statement-breakpoint
ALTER TABLE "bud_commit_hold" ADD CONSTRAINT "bud_hold_thread_owner_fk" FOREIGN KEY ("thread_id","bud_id","created_by_user_id") REFERENCES "public"."thread"("thread_id","bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bud_commit_hold_bud_idx" ON "bud_commit_hold" USING btree ("bud_id","last_used_at");