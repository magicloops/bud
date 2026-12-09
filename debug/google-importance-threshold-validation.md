# Google importance threshold validation

## Environment and scope

Local macOS, Node 22, package-local pnpm/tsx and PostgreSQL. The feature branch
is `prashanth/threshold`, based on PR 186 at `35d1287`.
No Google watcher, real inbox read, notification delivery, deployed change,
database schema change or new dependency is part of this validation.

## Observations during implementation

- The user confirmed evaluator-only scope and actionable/time-sensitive alerts.
  The initial predicate accepted any directly relevant high-importance verdict,
  including a consequential FYI requiring no action or timely attention. Add a
  required `attention` category and enforce that gate independently of severity;
  passive updates must stay quiet even when the preview threshold is lowered.

- `pnpm exec eslint src/google/importance-classifier.ts src/google/importance-classifier.test.ts`
  initially reported `require-yield` in the unused mock stream and
  `no-control-regex` in single-line output validation. The mock now yields an
  explicit unexpected-use error and validation checks character codes.
  The same two lint rules also identified the normalizer's ID validator and
  integration-test mock; they use the same correction.
- Integration review found that optional Calendar fields and Gmail attachment
  metadata could retain JavaScript `undefined`. The classifier deliberately
  requires JSON-safe evidence. Normalization must omit absent fields explicitly;
  integration fixtures exercise the real normalizer/classifier boundary.
- Cancellation while registering the parent abort listener could occur before
  the internal rejection listener existed. A race regression exercises that
  ordering; the rejection listener must be installed first.
- `pnpm exec tsx scripts/evaluate-google-importance.ts` exits 1 with:
  `No provider is configured for gpt-6-luna. Configure that provider to run semantic evaluation; --check-inputs checks fixtures only.`
  Local configuration has neither an OpenAI nor an Anthropic key. Do not count
  mocked classifications or fixture validation as a successful semantic eval.
- An initial root command used `pnpm --dir service exec node --import tsx --test service/src/google/importance.test.ts`
  and reported `Could not find 'service/src/google/importance.test.ts'`.
  Package-local commands resolve paths from `service/`; the corrected command
  uses `src/google/importance.test.ts` and passed all 12 evaluator/HTTP tests.

## Commands

Run from `service/`:

```sh
pnpm build
pnpm exec node --import tsx --test src/google/importance*.test.ts
pnpm exec tsx scripts/evaluate-google-importance.ts --check-inputs
pnpm exec tsx scripts/evaluate-google-importance.ts
```

PostgreSQL authorization regressions opt in with `BUD_DATA_DB_TEST=1` and an
isolated local database. No stored personal data or real Google credentials are
needed.

## Initial results

- All 48 new classifier, normalizer, preview and authorization tests passed,
  including the PostgreSQL fixture with two Bud owners and three Google identities.
- Full service suite: **1,058 passed, zero failed, zero skipped**. The run used
  an isolated migrated database, an ephemeral local TLS certificate for WSS,
  and `DEFAULT_MODEL=gpt-5.6-luna` for the two previously documented upstream
  fixtures that expect that model. This does not change the product default.
- Production service build passed. ESLint passed for the new importance modules
  and tests plus the changed Google routes. The existing connection module has
  only its pre-existing missing-return-type warnings; the new method is typed.
- All 18 synthetic scenario inputs normalized successfully: 15 ready for model
  assessment and three deterministically skipped. No positive fixture was skipped.
  This is fixture validation, **not** a semantic quality result.
- The initial full-suite source snapshot exactly matched the working service
  sources. Only documentation changed after that snapshot.
- Live classification remains unmeasured because no model provider credentials
  are configured locally. Live Google monitoring and notifications remain
  separate from this evaluator/preview change.

The scratch database and temporary TLS private key were removed after testing.

## Confirmed actionable/time-sensitive policy

The user chose evaluator-only scope and alerts only for actionable or
time-sensitive updates. Verdicts now require `attention` to be `none`,
`action_required` or `time_sensitive`; the server refuses a notify decision for
`none` even if the model rates the item urgent and directly relevant. The existing
relevance and importance threshold gates still apply. Missing or invalid
attention is an invalid assessment, not a silent default.

- All **133 Google, importance and migration tests passed**, with PostgreSQL
  enabled and zero skips. These include all 50 importance-specific tests.
- Service production build and importance-module/test ESLint passed.
- All 19 semantic fixture inputs validated: 16 ready and three intentionally
  skipped. The added case is a consequential but non-actionable benefits FYI.
- The earlier 1,058-test full-suite run predates this policy tightening. The
  affected Google suites and build were rerun for this change; the live model
  limitation remains unchanged.

## December 2 retest and provider checks

- Reran all 133 Google, importance and migration/schema tests on Node 22.23.2
  and an isolated PostgreSQL 17.11 database: 133 passed, zero failures or skips.
  The scratch database was removed after the run.
- Production service build, focused importance/routes ESLint and diff checks
  passed. No application change was necessary for this retest.
- The primary checkout's existing development environment contains provider
  credentials, unlike this worktree's default environment. Ran the synthetic
  evaluation using that environment through `DOTENV_CONFIG_PATH`; it made no
  Google calls and sent no notifications.
- The configured `gpt-5.6-luna` evaluation produced zero classifications, three
  deterministic skips and 16 deferred provider failures. A single diagnostic
  request established HTTP 401 with code `invalid_api_key`. A separate synthetic
  check of configured `claude-haiku-4-5` also returned HTTP 401. Secret values and
  raw provider error bodies were not logged. The production model was unchanged.
- Live semantic accuracy remains unmeasured until valid provider credentials
  are available. Authentication failures correctly return `notify:false` and
  `status:deferred`; they do not count as successful low-importance decisions.

## December 8 PR conflict resolution

- PR #187 retained the original Google feature commits, while main contained
  their squash merges. A trial merge reported duplicate Google additions,
  migration/dependency conflicts and two independently appended auth checklists.
- Rebase only the threshold commit `c42ba7f` (after `35d1287`) onto main
  `b15f868`. Main already has the same Google implementation; its only difference
  from that prerequisite commit, before uploads, is an expanded validation note.
- Preserve both the chat-upload and Google-importance checklist sections. Keep
  main's migration history and dependencies unchanged. No application behavior,
  deployment, production database mutation or notification delivery is part of
  this fix.
- The full checked-in migration chain applied successfully to an isolated local
  PostgreSQL database. All 132 tests from `src/google/*.test.ts` and
  `src/db/google-accounts-migration.test.ts` passed with `BUD_DATA_DB_TEST=1`,
  zero failures and zero skips. The service production build passed.
- All 19 synthetic inputs validated: 16 ready and three intentionally skipped.
  This checks normalization only, not live model quality.
- Diff checks passed. Google sources and the evaluation script are identical
  to the original PR head; main's dependencies, schema and migrations are
  unchanged.

## December 9 isolated PR review

- Exact PR head `775eb1a` passes all 50 importance tests with PostgreSQL enabled
  on Node 22.23.2 and a fresh isolated PostgreSQL 17.11 database.
- Merging current main `d846e2b` conflicts only in the auth checklist: main
  removed the upload feature, while the threshold section followed it. Preserve
  main's checklist and append only the Google importance section. Keep main's
  dependencies, schema and migration history unchanged.
- Reproduced incomplete attachment evidence: an unread PDF accompanied only by
  “Please see the attached document.” and a normal signature returns `ready`.
  The length guard counts the signature as meaningful content. Strip conventional
  signature blocks for this completeness check only, preserve original model
  evidence, and defer pointer-only bodies. Cover plain text and HTML alongside
  a meaningful-action control so attachments do not blanket-suppress valid mail.
- Strengthen the opt-in synthetic evaluation with explicit attention categories
  for action without a deadline and time-sensitive notices needing no response,
  full-shaped prompt injections, resolved requests and unrelated shared events.
  Live model calls use synthetic evidence only and an isolated ignored credential
  file; no Google reads/writes, watchers or notifications are involved.
- Original-base installation under ambient pnpm 12 generated an untracked
  `pnpm-workspace.yaml` and exited `ERR_PNPM_IGNORED_BUILDS`. Removed that
  generated file and installed current main's unchanged lockfile using its
  pinned pnpm 10.34.9; installation succeeded.

### Final results

- The attachment regression failed before the patch (16/17 normalizer tests
  passed), then all 17 passed. It covers plain-text conventional sign-offs,
  the standard `-- ` separator, HTML paragraphs/line breaks, a longer pointer
  without a signature, and a meaningful approval request whose original text
  remains unchanged in the evidence.
- All **133 Google and Google-account migration tests passed**, zero failures
  and zero skips, against the isolated database with PostgreSQL enabled. This
  includes 51 importance tests and account ownership/revocation races.
- Service production build, source-module ESLint and an explicit strict
  TypeScript check of the top-level evaluation script passed. The normal ESLint
  config only includes `src/**/*.ts`, so its ignored-script warning is not
  counted as script validation.
- Original live synthetic suite: **19/19 passed** on `gpt-5.6-luna`.
- Expanded suite: **25/25 passed on both `gpt-5.6-luna` and `gpt-6-luna`**.
  Each run produced 21 classifications, three deliberate skips and one expected
  unread-attachment deferral. No provider failures or unexpected deferrals.
  Necessary action without a deadline returned `action_required`; an imminent
  accepted meeting move needing no reply returned `time_sensitive`. Passive and
  resolved updates, full-shaped Gmail/Calendar prompt injections and another
  person's shared-calendar change stayed quiet.
- All 25 fixture preparation expectations passed without a model. This is a
  finite synthetic evaluation, not a claim about every real inbox or calendar.
- Main's schema, migration history and package/lockfile are unchanged. The
  main-relative patch contains only the original 16 threshold files. The local
  merge remains uncommitted; no remote branch or PR was changed.

Validation commands from the isolated worktree's `service/`:

```sh
DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_threshold_validation_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/google/*.test.ts src/db/google-accounts-migration.test.ts
DOTENV_CONFIG_PATH=/dev/null pnpm build
DOTENV_CONFIG_PATH=/dev/null pnpm exec eslint src/google/importance*.ts src/google/routes.ts
DOTENV_CONFIG_PATH=/dev/null pnpm exec tsc --noEmit --strict --target ES2022 --module ES2022 --moduleResolution node --esModuleInterop --skipLibCheck --resolveJsonModule --types node scripts/evaluate-google-importance.ts
DOTENV_CONFIG_PATH=/dev/null DEFAULT_MODEL=gpt-5.6-luna pnpm exec tsx scripts/evaluate-google-importance.ts --check-inputs
DOTENV_CONFIG_PATH=/dev/null node --env-file=.env.semantic --import tsx scripts/evaluate-google-importance.ts
DOTENV_CONFIG_PATH=/dev/null GOOGLE_IMPORTANCE_MODEL=gpt-6-luna node --env-file=.env.semantic --import tsx scripts/evaluate-google-importance.ts
```

`.env.semantic` is ignored, mode 0600, and contains only the existing local OpenAI
key plus the scratch database URL and fixture model selection. No Google or
Sendblue credentials were copied; no notification or Google operation occurred.
