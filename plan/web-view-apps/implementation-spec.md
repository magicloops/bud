# Web views for existing services

## Objective

Keep private HTTP views, guest links and approved app keys working across the
upgrade. Any manager can start the service. Bud only observes and forwards to
the selected loopback host and port. A different process can inherit traffic.

## Scope and authorization

- Restore [daemon availability](phase-1-availability.md) on both control
  transports. Remove certificate handling, registration, the review UI and
  the extra database read per open. Check site eligibility in the existing
  stream update. Keep the guest session check after tracking.
- The signed-in owner manages a site via the owner-filtered lookup. Check
  the exact machine, host and port shown on create and resume under the site
  lock. The service chooses the target. Preserve tenant and owner stamps,
  guest attribution and per-thread machine grants. Agents cannot publish.
- Return to the existing app key lifecycle. Disclose keys across aliases of
  the same machine and port. Require exact owner acknowledgement and pause
  access upon new approvals. Keep the [sharing rules](../web-view-sharing/implementation-spec.md).
- Remove the unreleased enrollment migrations. Preserve active URLs, keys,
  sessions, permissions and attachments. Do not resurrect revoked access.
  Record future [optional enrollment](../../design/web-view-enrollment.md)
  separately.

## Validation and rollout

Update the proxy, routes, data, daemon, workbench and database specs and
[wire contract](../../docs/proto.md). Verify migration continuity through
0090 with populated fixtures, key handoff and access, stale consent, expiry,
revocation, offline one-use links and live HTTP over both carriers. Run Rust,
TypeScript and render tests and the [owner checks](../init-auth/validation-checklist.md#web-view-availability).

Apply the sharing migrations through 0089 and 0090_web_view_listener.sql.
Deploy the service and web together, reload older dialogs for expected_target,
then restart the updated daemon for availability. Older daemons show unknown.
PROXY_SHARING_ENABLED controls guest sharing. Leave sharing off outside
trusted deployments while the [release checks](../../TODO.md) remain open.
