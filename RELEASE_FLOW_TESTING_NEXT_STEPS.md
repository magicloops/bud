# Release Flow Testing Next Steps

## Goal

After this branch merges, prove that the GitHub Release archive and
`https://get.bud.dev` promotion path work end to end with a canary version
before exposing the public install command.

## Current Canary Status

Validated on 2026-05-31:

- release workflow succeeded for `v0.0.1-install-canary.5`
- `Promote get.bud.dev` succeeded for `v0.0.1-install-canary.5`
- `https://get.bud.dev/releases/stable/manifest.json` serves a stable manifest
  for `v0.0.1-install-canary.5`
- `/install.sh` returns the installer script
- versioned artifact URLs return first-party redirects to exact GitHub Release
  asset URLs
- unknown paths return `404`
- unsupported methods return `405`

Deferred while the GitHub repo remains private:

- unauthenticated archive-byte downloads through the GitHub Release redirect
- archive SHA-256 verification from public `get.bud.dev` URLs
- public tokenless install
- authenticated claim install

Validated after making the repo public:

- unauthenticated archive-byte downloads through `get.bud.dev` redirects
- SHA-256 and size verification for all three stable manifest artifacts
- safe macOS arm64 installer smoke with `BUD_INSTALL_SKIP_BOOTSTRAP=1`
- `bud --version` after the safe install

Still pending:

- deploy the installer `bud doctor` environment fix by rerunning
  `Promote get.bud.dev` after this patch is merged
- public tokenless install through QR/link fallback
- authenticated claim install

## Preconditions

- The branch is merged into the default branch.
- GitHub Release immutability is enabled for the repo.
- GitHub Actions is enabled for the repo.
- `get.bud.dev` DNS is managed in Cloudflare.
- Cloudflare secrets are configured before running promotion:
  - `CLOUDFLARE_API_TOKEN`
  - `CLOUDFLARE_ACCOUNT_ID`
- The Cloudflare token is scoped to deploy the `get-bud-dev` Worker and manage
  the needed route/custom domain.

## 1. Run A Canary GitHub Release

Use a unique version every time because immutable releases should not be
overwritten. Prefer a plain `v*` tag for the first test.

Example:

```sh
git checkout main
git pull --ff-only
git tag v0.0.0-install-canary.1
git push origin v0.0.0-install-canary.1
```

Notes:

- The release workflow uses `gh release create --verify-tag`, so the release
  version must have a matching Git tag.
- Avoid reusing a canary tag/version after a failed publish.
- The workflow also listens for `bud-v*` tags, but the safest first test is a
  plain `v*` tag because the publish step verifies the normalized release tag.

## 2. Verify GitHub Release Outputs

In the `Bud Release Artifacts` workflow:

- confirm all three build jobs pass:
  - `aarch64-apple-darwin`
  - `x86_64-apple-darwin`
  - `x86_64-unknown-linux-gnu`
- confirm `protoc` installs on macOS and Ubuntu runners
- confirm each build prints `bud --version`
- confirm manifest generation succeeds
- confirm publish refuses to overwrite an existing release

On the created GitHub Release, verify assets:

- `bud-aarch64-apple-darwin.tar.gz`
- `bud-x86_64-apple-darwin.tar.gz`
- `bud-x86_64-unknown-linux-gnu.tar.gz`
- `checksums.txt`
- `manifest.v0.0.0-install-canary.1.json`

Download and inspect:

```sh
version=v0.0.0-install-canary.1
tmpdir="$(mktemp -d)"
gh release download "$version" --dir "$tmpdir"
ls -la "$tmpdir"
cat "$tmpdir/checksums.txt"
cat "$tmpdir/manifest.$version.json"
```

Confirm the manifest artifact URLs are first-party `https://get.bud.dev/...`
URLs, not GitHub `latest` URLs.

## 3. Configure And Deploy get.bud.dev

Before promotion:

- attach `get.bud.dev` to the `get-bud-dev` Worker route/custom domain
- confirm `deploy/get-bud-dev/wrangler.toml` points at the intended Worker
- confirm Worker logs do not expose claim tokens or device secrets

Run the manual `Promote get.bud.dev` workflow with:

- `version`: the canary version
- `smoke`: `true`

The workflow should:

- download `manifest.<version>.json` from the immutable GitHub Release
- generate Worker static promotion assets
- deploy through Wrangler
- smoke `/install.sh`
- smoke `/releases/stable/manifest.json`
- verify stable manifest version equals the promoted version
- smoke a versioned Linux archive URL redirect

## 4. Manual Smoke Commands

After promotion:

```sh
version=v0.0.0-install-canary.1

curl -fsSI https://get.bud.dev/install.sh
curl -fsSI https://get.bud.dev/releases/stable/manifest.json
curl -fsSL https://get.bud.dev/releases/stable/manifest.json
curl -fsSI "https://get.bud.dev/releases/$version/bud-x86_64-unknown-linux-gnu.tar.gz"
```

While the GitHub repository is private, the final GitHub Release asset URL can
return `404` to unauthenticated clients even when the Worker redirect itself is
correct. Do not count full archive download or install validation as complete
until artifact bytes are publicly reachable.

Once the repo is public, follow redirects and verify every archive against the
stable manifest before running clean-machine installs.

Optional safe local install smoke that avoids touching the normal `~/.bud`:

```sh
tmpdir="$(mktemp -d)"
curl -fsSL https://get.bud.dev/install.sh \
  | env BUD_INSTALL_ROOT="$tmpdir/.bud" BUD_INSTALL_SKIP_BOOTSTRAP=1 sh
"$tmpdir/.bud/bin/bud" --version
"$tmpdir/.bud/bin/bud" doctor
```

For authenticated install, use the exact service-generated command from the web
or API. Confirm:

- the generated command carries `BUD_CLAIM_ID`
- claim redemption creates or reuses the expected Bud
- the redeemed Bud is owned by the issuing browser user
- the claim cannot be redeemed again
- the claim token is not written to `~/.bud/bud.env`

## 5. Rollback Drill

Rollback should only repoint stable; it should not mutate release assets.

1. Pick a previous known-good immutable release.
2. Run `Promote get.bud.dev` with that previous version.
3. Confirm stable manifest now reports the previous version.
4. Confirm versioned artifact URLs for both old and new versions still work.
5. Re-promote the desired canary/current version if needed.

If the Worker script/config deploy is bad, use Cloudflare deployment history or
CI redeploy to restore the previous Worker version, then rerun the smoke
commands above.

## 6. First Clean-Machine Matrix

Run both public tokenless and authenticated claim installs on:

- macOS 13+ arm64
- macOS 13+ x86_64
- Ubuntu 22.04 x86_64
- Ubuntu 24.04 x86_64

For each host:

- verify manifest fetch
- verify archive redirect
- verify SHA-256 check
- verify `~/.bud/bin/bud`
- verify `bud --version`
- verify `bud doctor`
- verify missing tmux remediation where applicable
- verify claim/reconnect
- verify terminal send/observe with real tmux
