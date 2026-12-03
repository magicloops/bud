# Daemon Installer Follow-Up Handoff

## Current Boundary

Local implementation is in place for the GitHub Releases plus `get.bud.dev`
installer path. The remaining work is mostly live-release validation, service
management, web/docs integration, and public-launch hardening.

Live canary status as of 2026-05-31:

- `v0.0.1-install-canary.5` was published and promoted to `get.bud.dev`
- the stable manifest is live at `/releases/stable/manifest.json`
- `/install.sh`, stable manifest headers, versioned artifact redirects,
  unknown-path `404`, and unsupported-method `405` have been validated
- after the repo was made public, all three stable manifest artifacts were
  downloadable unauthenticated through `get.bud.dev` redirects and matched their
  manifest SHA-256 and size values
- a safe macOS arm64 installer smoke with `BUD_INSTALL_SKIP_BOOTSTRAP=1`
  installed the canary binary and `bud --version` worked
- a local installer patch now runs `bud doctor` with the installer production
  env and without `BUD_CLAIM_ID`; rerun `Promote get.bud.dev` after merging to
  deploy that installer fix

## Immediate External Validation

Complete these before calling the installer path production-ready:

- run the release workflow from merged `main` with a unique canary tag
- verify all target archives, checksums, and manifest on GitHub Releases
- configure Cloudflare secrets for the promotion workflow
- attach `get.bud.dev` to the Worker route/custom domain
- run the promotion workflow with smoke enabled
- rerun `Promote get.bud.dev` after merging the installer doctor-env fix
- validate rollback by promoting a previous known-good release
- run the clean-machine matrix from `RELEASE_FLOW_TESTING_NEXT_STEPS.md`

Acceptance criteria:

- public tokenless install reaches QR/link claim fallback
- authenticated install redeems a 10 minute single-use claim
- existing identities are preserved
- checksum and manifest failures fail closed
- no partial current binary replacement on artifact download failure
- terminal send/observe works through tmux after install

## Daemon-Readiness Remaining Items

### Runtime Foundation Follow-Ups

- decide whether the service config file should live under the effective
  `BUD_BASE_DIR`
- resolve production disclosure/narrowing for file and proxy capabilities
- document the production posture for `--local` as a dev/multi-instance feature

### User Service Install

The current installer starts Bud in the foreground by default. The broader
daemon-readiness plan still needs managed background services:

- macOS launchd user agent
- Linux systemd user service
- foreground/manual fallback for unsupported systems
- `bud service status`
- stop/restart commands or documented equivalents
- upgrade behavior that restarts the service safely
- uninstall behavior that preserves or explicitly handles identity

Recommended next phase:

1. Add daemon subcommands or installer-managed helpers for service lifecycle.
2. Generate launchd/systemd files from the same installed binary path and env
   file.
3. Add local fixture tests for generated plist/unit content.
4. Validate on real macOS and Ubuntu hosts.

### Web Install Surface

The service can already create install claims and return a generated command.
The web product still needs the user-facing install flow:

- add-device or Bud rail entry point
- public tokenless command display
- authenticated generated command display
- copy button using the exact service response
- claim expiration/redeemed/conflict states
- QR/link fallback copy
- capability and tmux dependency disclosure

Authorization guardrail:

- browser claim reads remain owner-scoped
- signed-in non-owner reads return `404`
- no browser response exposes `device_secret`

### Documentation

Public docs still need:

- supported OS/architecture matrix
- install path
- tmux dependency and remediation
- tokenless install command
- authenticated install command behavior
- upgrade steps
- uninstall steps
- service status/restart steps after service management exists
- known limitations for GitHub-origin artifact downloads

## Install-Script Remaining Items

### Release Archive

- run a real release workflow dry run for the required target matrix
- confirm downloaded archives match `checksums.txt`
- confirm artifact attestations exist or deferral is documented
- confirm immutable release assets are not modified after promotion

### get.bud.dev Worker

- attach the custom domain
- verify live `GET` and `HEAD` behavior
- verify stable manifest JSON
- verify versioned artifact redirects
- verify unknown path `404`
- verify unsupported method `405`
- confirm Worker runtime does not need GitHub API access

### Installer

- validate `bud --version` after a real install
- validate tokenless QR/link fallback after real install
- validate missing tmux output on macOS and Ubuntu
- validate support/debug output includes enough version, target, and failed URL
  context for user reports

### Failure And Recovery

- validate GitHub Release download failure behavior outside local fixtures
- validate public artifact downloads once the repo is public or a public mirror
  exists
- validate Cloudflare Worker rollback restores the previous stable manifest
- validate bad stable manifest rollback
- decide whether to add an R2/S3 mirror before public launch

Mirror decision gate:

- add R2/S3 mirror support if GitHub Release downloads are unreliable during
  install windows, blocked by target environments, or too slow for the desired
  launch quality
- keep GitHub Releases as the canonical immutable archive even if a mirror is
  added

## Security And Release Hardening

Recommended follow-ups before broad public launch:

- run `cargo audit` or equivalent
- add shellcheck for `install.sh`
- decide whether artifact attestations are required on every production release
- add macOS code signing and notarization
- decide whether Linux packages or Homebrew formula should complement
  `install.sh`
- document supported minimums:
  - macOS 13+
  - Linux glibc 2.35+

## Known Gotchas

- Immutable GitHub Releases mean every test should use a unique version.
- The release workflow verifies the Git tag for the normalized release version;
  use plain `v*` tags for the first canary unless the `bud-v*` path is adjusted
  and validated.
- The v1 installer does not bundle or auto-install tmux.
- The v1 installer does not yet install a background user service.
- The v1 archive origin is GitHub Releases only; Cloudflare serves manifests and
  redirects, not artifact bytes.
