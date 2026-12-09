# Debug: local iMessage callback recovery

## Environment
- Local `prashanth/imessages` service on 3000, web on 5173, callback-only gateway on 3011.
- Sendblue receive webhook points to a temporary Cloudflare Quick Tunnel.
- The test Bud was originally claimed without starting a daemon for cloud-only conversation tests.

## Repro Steps
1. Open the existing local Text Bud conversation: its device remains offline.
2. Fetch local `/readyz` and web root: both return 200.
3. POST an empty JSON object to the public callback origin: DNS fails with `ENOTFOUND`.

## Observed
- `cloudflared tunnel --url http://127.0.0.1:3011 --no-autoupdate` remains running.
- Its log records repeated `Unauthorized: Tunnel not found` after earlier successful connections and network timeouts.
- Both OS DNS lookup and direct DNS resolution return `ENOTFOUND` for the old tunnel host; Sendblue's API still resolves normally.

## Expected
The real test daemon connects to the owned test Bud, and Sendblue can deliver incoming texts/status callbacks to the local service.

## Hypotheses
The ephemeral Cloudflare tunnel registration expired or was removed after network interruptions. A running tunnel process alone is insufficient evidence of readiness.

## Proposed Fix
- Start the real daemon using the existing legitimately claimed test identity and a separate base directory.
- Replace only the failed temporary tunnel, update local `SENDBLUE_PUBLIC_BASE_URL` and the existing Sendblue receive subscription, and restart the local service to load the new callback origin.
- Preserve the callback-only gateway and webhook secret; verify public auth rejection and a real round trip.
- No application code or schema change is expected.

## Resolution and validation
- Replaced the failed Quick Tunnel with `https://<local-callback-origin>`, still forwarding only to the callback gateway on localhost:3011.
- Added the new receive subscription with the existing secret, verified it, then removed only the expired callback URL. Sendblue inventory contains exactly one receive hook with the matching secret.
- Refreshed the local callback origin and restarted service/web. Both return 200; the public webhook rejects an unauthenticated JSON request with 403 and public account routes remain inaccessible (404).
- The real daemon authenticated as the existing owned test Bud using isolated local state. The browser's offline banner disappeared and terminal output streamed normally.
- A real iMessage requested `terminal.run` with `printf 'BUD_LOCAL_DAEMON_OK\\n'`. At 7:22 PM PST the web transcript and terminal showed `BUD_LOCAL_DAEMON_OK` with exit code 0, and the same result arrived in macOS Messages.
- Service/web, callback gateway, recovered tunnel, and the daemon remain running for user testing. No application code, schema, or production deployment changed for this recovery.

## Dedicated Sendblue line change

- The user upgraded to dedicated service. The authenticated dashboard lists the new assigned line `<dedicated Sendblue number>`; the former sandbox line `<former sandbox number>` is no longer assigned.
- The receive webhook remains correct and is subscribed to all lines. Local environment configuration and the verified local connection still point to the former line.
- Before switching, the local outbox has no pending or sending rows. Stop the local service, update its configured sender and the exact owner-filtered verified connection, preserve its verification and thread, and restart. Keep historical delivery addresses unchanged.
- Validate readiness, daemon reconnection, and a real inbound/outbound exchange with the dedicated number. No production configuration, schema, provider subscription, or credentials need changes.

Completed: the local sender and exact verified owner connection now use
`<dedicated Sendblue number>`. Verification timestamp and connection identity were preserved;
historical deliveries retain their actual original sender. Service/web restarted
in execution session 50421, readiness passed, and the device reconnected. At
7:36 PM PST native Messages and provider delivery receipts confirmed a real
round trip on the new number, followed by the offline-notice acceptance test.
The recovered conversation is
`http://localhost:5173/<bud_id>/<thread_id>`.
