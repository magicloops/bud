CREATE TABLE "web_view_listener" (
	"machine_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"target_host" text NOT NULL,
	"target_port" integer NOT NULL,
	"state" text NOT NULL,
	"watch_id" text NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"state_changed_at" timestamp with time zone NOT NULL,
	"last_listening_at" timestamp with time zone,
	"stopped_ms" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "web_view_listener_machine_id_created_by_user_id_target_host_target_port_pk" PRIMARY KEY("machine_id","created_by_user_id","target_host","target_port"),
	CONSTRAINT "web_view_listener_state" CHECK ("web_view_listener"."state" in ('running','stopped','unknown')),
	CONSTRAINT "web_view_listener_target" CHECK ("web_view_listener"."target_host" in ('127.0.0.1','::1','localhost') and "web_view_listener"."target_port" between 1 and 65535)
);
--> statement-breakpoint
ALTER TABLE "web_view_listener" ADD CONSTRAINT "web_view_listener_owner_fk" FOREIGN KEY ("machine_id","created_by_user_id") REFERENCES "public"."machine"("machine_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;