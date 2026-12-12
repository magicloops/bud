# Web views for existing services

The [implementation plan](implementation-spec.md) covers the current port
model, access rules and upgrade. The daemon reports availability for owned
loopback endpoints. The service retains web view URLs and permissions.

| Work | Status |
|---|---|
| [Connection experiments](phase-0-connection-verification.md) | [Local findings](phase-0-findings.md) show why a running listener cannot prove identity. |
| [Listener availability](phase-1-availability.md) | Implemented for both control transports. Linux and physical mobile checks remain. |
| [Port sharing](../web-view-sharing/implementation-spec.md) | Includes owner consent, data disclosure, quotas and revocation. |

[Optional enrollment](../../design/web-view-enrollment.md) is deferred.
