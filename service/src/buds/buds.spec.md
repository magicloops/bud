# Buds

*Parent: [../src.spec.md](../src.spec.md)*

## Purpose

Creating the agent Bud: the entity a thread talks to. A Bud has a name, an
accent colour and the machines it has been granted; it owns no machine and can
exist with none. The REST routes are in `../routes/buds.ts`.

## Files

### `repository.ts`

| Export | Purpose |
|--------|---------|
| `createBud(tx, { owner, name, tenantId?, machineId?, accentColor? })` | Insert a Bud inside the caller's transaction. With `machineId`, also insert a default grant and record it as the Bud's origin machine. The accent defaults to the next free palette colour among the owner's other Buds (`../bud-accent.ts`). The caller has already established that `owner` owns the machine; the grant's composite foreign keys refuse it otherwise |
| `cloneBud(tx, { owner, sourceBudId, createdByThreadId?, listed? })` | A new Bud with the source's colour, default model, content pointer (`content_commit`, so it shares the source's `BUD.md`, skills and history until either changes) and grants (default included), named by `cloneName`, recording `cloned_from_bud_id`. Threads are not copied. Null when the owner has no such live Bud |
| `cloneName(source, taken)` | "Bud copy", then "Bud copy 2", …, within the name limit |
| `newBudId()` | `bud_<ULID>` |
| `BUD_NAME_MAX_LENGTH` | 120 |

Callers: device claim (`../routes/device-auth.ts`), which gives a newly
claimed machine that no Bud can use a Bud of its own, and the dev enrollment
bypass on both gateways.

## Dependencies

- `../db/schema.js` (`budTable`, `budMachineTable`), `../bud-accent.js`, `ulid`

## Phase 2b additions

- `grantMachine(tx, { owner, budId, machineId })`: grant a machine to one of the owner's live
  Buds, as its default if it has none. No-op when the grant exists; false when the owner has
  no such Bud. Used by the claim flow when a claim names a Bud.
- `FIRST_BUD_NAME` ("Bud"): the name of the Bud created with a new user profile
  (`../auth/session.ts` `ensureUserProfile`) and of a Bud created with no name.
- A Bud is soft-deleted (`deleted_at`); `createBud`'s accent assignment looks at live Buds.

### `repository.test.ts`

Unit tests with a fake transaction: `createBud` (next free palette colour among the
owner's live Buds, an explicit accent kept, default grant and origin machine when a
machine is given) and `grantMachine` (first machine is the default, a later one is not,
an existing grant is a no-op, another owner's or a deleted Bud returns false).

When cloning, `repository.ts` holds share locks on the owner's source
machine grants through the copy transaction, including CLI delegation.
