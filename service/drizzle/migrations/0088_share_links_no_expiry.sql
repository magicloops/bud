ALTER TABLE "proxied_site_guest_session" ALTER COLUMN "expires_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "proxied_site_share" ALTER COLUMN "expires_at" DROP NOT NULL;