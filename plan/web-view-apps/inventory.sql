-- Run read-only before migration 0092. Group within the owner and machine
-- boundary, then report counts without customer identifiers, routes or secrets.
WITH views AS (
  SELECT s.*,
    count(*) OVER (PARTITION BY created_by_user_id,machine_id,target_port,target_host,enabled,
      substring(endpoint_host from position('.' in endpoint_host)+1)) AS same_endpoint,
    count(*) OVER (PARTITION BY created_by_user_id,machine_id,target_port) AS same_port
  FROM proxied_site s
), attachments AS (
  SELECT t.thread_id,v.created_by_user_id,v.machine_id,v.target_port,count(*)-1 AS duplicates
  FROM thread_web_view t JOIN views v USING(proxied_site_id,machine_id,created_by_user_id)
  GROUP BY 1,2,3,4
)
SELECT count(*) AS sites,
  count(*) FILTER (WHERE enabled) AS enabled,
  count(*) FILTER (WHERE same_endpoint>1) AS views_with_exact_duplicates,
  count(*) FILTER (WHERE same_port>1) AS views_sharing_port,
  (SELECT coalesce(sum(duplicates),0) FROM attachments) AS extra_attachments,
  (SELECT count(*) FROM proxied_site_share WHERE revoked_at IS NULL AND suspended_at IS NULL
    AND (expires_at IS NULL OR expires_at>now())) AS unrevoked_links,
  (SELECT count(*) FROM data_app_key WHERE status IN ('handoff_pending','installed')) AS keys,
  (SELECT count(*) FROM data_access_request WHERE status='pending') AS pending
FROM views;
