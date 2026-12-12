CREATE TABLE "machine_app" (
	"app_id" text PRIMARY KEY NOT NULL,
	"machine_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"target_host" text NOT NULL,
	"target_port" integer NOT NULL,
	"registration" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'verified' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "machine_app_binding" UNIQUE("app_id","machine_id","created_by_user_id","target_host","target_port","registration"),
	CONSTRAINT "machine_app_valid" CHECK ("machine_app"."generation" > 0 and "machine_app"."state" in ('verified','retired') and "machine_app"."registration" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "data_access_request" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "data_access_request" ADD COLUMN "app_generation" integer;--> statement-breakpoint
ALTER TABLE "proxied_site_guest_session" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "proxied_site_guest_session" ADD COLUMN "app_generation" integer;--> statement-breakpoint
ALTER TABLE "proxied_site_share" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "proxied_site_share" ADD COLUMN "app_generation" integer;--> statement-breakpoint
ALTER TABLE "proxied_site" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "proxied_site" ADD COLUMN "app_generation" integer;--> statement-breakpoint
ALTER TABLE "proxied_site" ADD COLUMN "registration" text;--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_grant" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_grant" ADD COLUMN "app_generation" integer;--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_session" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_session" ADD COLUMN "app_generation" integer;--> statement-breakpoint
ALTER TABLE "machine_app" ADD CONSTRAINT "machine_app_owner_fk" FOREIGN KEY ("machine_id","created_by_user_id") REFERENCES "public"."machine"("machine_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "machine_app_current" ON "machine_app" USING btree ("machine_id","created_by_user_id","target_host","target_port") WHERE "machine_app"."state" = 'verified';--> statement-breakpoint
ALTER TABLE "proxied_site" ADD CONSTRAINT "proxied_site_binding_fk" FOREIGN KEY ("app_id","machine_id","created_by_user_id","target_host","target_port","registration") REFERENCES "public"."machine_app"("app_id","machine_id","created_by_user_id","target_host","target_port","registration") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "proxied_site_canonical" ON "proxied_site" USING btree ("created_by_user_id","machine_id","app_id") WHERE "proxied_site"."enabled" and "proxied_site"."app_id" is not null;--> statement-breakpoint
ALTER TABLE "proxied_site" ADD CONSTRAINT "proxied_site_binding" CHECK (("proxied_site"."app_id" is null and "proxied_site"."registration" is null and "proxied_site"."app_generation" is null and "proxied_site"."target_scheme" = 'http')
      or ("proxied_site"."app_id" is not null and "proxied_site"."created_by_user_id" is not null and "proxied_site"."registration" is not null and "proxied_site"."app_generation" is not null and "proxied_site"."app_generation" > 0 and "proxied_site"."target_scheme" = 'https'));