# Web views for existing services

The [implementation plan](implementation-spec.md) covers the current port
model, access rules and upgrade. The daemon reports availability for owned
loopback endpoints. The service retains web view URLs and permissions.

| Work | Status |
|---|---|
| [Connection experiments](phase-0-connection-verification.md) | [Local findings](phase-0-findings.md) show why a running listener cannot prove identity. |
| [Listener availability](phase-1-availability.md) | Implemented for both control transports. Linux and physical mobile checks remain. |
| [Phase 2 · Choose a port for a new project](phase-2-port-selection.md) | Implemented. Port lookup and guidance tested with an isolated database. |
| [Phase 3 · Describe availability accurately](phase-3-agent-availability.md) | Implemented. Open and list summaries distinguish transport and listener evidence. |
| [Phase 4 · Give the user the right link](phase-4-preview-links.md) | Implemented in guidance and tool results. Cross-device verification remains. |
| [Phase 5 · Verify the preview](phase-5-preview-validation.md) | Implemented in the built-in skills. Live agent evaluations remain. |
| [Port sharing](../web-view-sharing/implementation-spec.md) | Includes owner consent, data disclosure, quotas and revocation. |

[Optional enrollment](../../design/web-view-enrollment.md) is deferred.
