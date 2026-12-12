-- Run during the coordinated writer pause, before creating any new web views.
-- No historical row contains proof of the application that received approval.
-- Keep all original references for owners and audit, without aliasing origins.
UPDATE proxied_site SET enabled = false, disabled_at = coalesce(disabled_at, now()),
 disable_reason = 'legacy_identity', updated_at = now()
 WHERE app_id IS NULL AND disable_reason IS DISTINCT FROM 'legacy_identity';
--> statement-breakpoint
UPDATE proxied_site_share SET suspended_at = now(), updated_at = now()
 WHERE revoked_at IS NULL AND suspended_at IS NULL
 AND proxied_site_id IN (SELECT proxied_site_id FROM proxied_site WHERE disable_reason = 'legacy_identity');
--> statement-breakpoint
UPDATE proxied_site_guest_session SET revoked_at = now() WHERE revoked_at IS NULL
 AND proxied_site_id IN (SELECT proxied_site_id FROM proxied_site WHERE disable_reason = 'legacy_identity');
--> statement-breakpoint
UPDATE proxied_site_viewer_session SET revoked_at = now() WHERE revoked_at IS NULL
 AND proxied_site_id IN (SELECT proxied_site_id FROM proxied_site WHERE disable_reason = 'legacy_identity');
--> statement-breakpoint
UPDATE proxied_site_viewer_grant SET consumed_at = now() WHERE consumed_at IS NULL
 AND proxied_site_id IN (SELECT proxied_site_id FROM proxied_site WHERE disable_reason = 'legacy_identity');
--> statement-breakpoint
UPDATE data_access_request SET status = 'canceled', version = version + 1, updated_at = now()
 WHERE status = 'pending' AND proxied_site_id IN (SELECT proxied_site_id FROM proxied_site WHERE disable_reason = 'legacy_identity');
--> statement-breakpoint
UPDATE data_app_key SET status = 'revoked', encrypted_envelope = NULL, revoked_at = now(),
 outcome_code = 'legacy_identity', version = version + 1, updated_at = now()
 WHERE status IN ('installed','handoff_pending') AND request_id IN (
 SELECT r.id FROM data_access_request r JOIN proxied_site s USING (proxied_site_id) WHERE s.disable_reason = 'legacy_identity');
