import assert from "node:assert/strict";
import test from "node:test";
import { getTableColumns, type SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { BUD_ACCENT_PALETTE } from "../bud-accent.js";
import { asBudId, asMachineId, budMachineTable, budTable } from "../db/schema.js";
import { createBud, grantMachine } from "./repository.js";

type Row = Record<string, unknown>;
type Tx = Parameters<typeof createBud>[0];

const dialect = new PgDialect();

/**
 * Evaluate a drizzle condition against a fixture row, so reads are filtered by
 * what the repository asked for (owner, Bud id, `deleted_at IS NULL`).
 * Supports `column = value` and `column IS NULL` joined by AND; anything else
 * throws rather than silently matching.
 */
function rowMatches(table: PgTable, condition: SQL | undefined, row: Row): boolean {
  if (!condition) return true;
  const query = dialect.sqlToQuery(condition);
  const keyByColumn = new Map(Object.entries(getTableColumns(table)).map(([key, column]) => [column.name, key]));
  return query.sql.replace(/^\((.*)\)$/, "$1").split(" and ").every((clause) => {
    const match = /^"[^"]+"\."([^"]+)" (?:= \$(\d+)|is null)$/.exec(clause);
    const key = match ? keyByColumn.get(match[1]!) : undefined;
    if (!match || !key) throw new Error(`unsupported condition: ${clause}`);
    return match[2] ? row[key] === query.params[Number(match[2]) - 1] : row[key] == null;
  });
}

/** A two-table in-memory transaction: inserts land in the rows later reads see. */
function makeTx(seed: { buds?: Row[]; grants?: Row[] } = {}) {
  const buds = [...(seed.buds ?? [])];
  const grants = [...(seed.grants ?? [])];
  const locks: string[] = [];
  const rowsOf = (table: unknown): Row[] => {
    if (table === budTable) return buds;
    if (table === budMachineTable) return grants;
    throw new Error("unexpected table");
  };
  const tx = {
    select() {
      return {
        from(table: PgTable) {
          let condition: SQL | undefined;
          let limit = Number.POSITIVE_INFINITY;
          const chain = {
            where: (next: SQL) => {
              condition = next;
              return chain;
            },
            for: (strength: string) => {
              locks.push(strength);
              return chain;
            },
            limit: (count: number) => {
              limit = count;
              return chain;
            },
            then: (resolve: (value: Row[]) => unknown, reject: (reason: unknown) => unknown) =>
              Promise.resolve()
                .then(() => rowsOf(table).filter((row) => rowMatches(table, condition, row)).slice(0, limit))
                .then(resolve, reject),
          };
          return chain;
        },
      };
    },
    insert(table: unknown) {
      return {
        values(values: Row) {
          rowsOf(table).push(values);
          return {
            returning: async () => [values],
            then: (resolve: (value: undefined) => unknown, reject: (reason: unknown) => unknown) =>
              Promise.resolve(undefined).then(resolve, reject),
          };
        },
      };
    },
  };
  return { tx: tx as unknown as Tx, buds, grants, locks };
}

const PINK = BUD_ACCENT_PALETTE[0]!;
const ORANGE = BUD_ACCENT_PALETTE[1]!;
const CYAN = BUD_ACCENT_PALETTE[2]!;

test("createBud takes the next free palette colour among the owner's live Buds", async () => {
  // A legacy Bud with no persisted colour resolves positionally to orange
  // (pink is taken), so the new Bud is cyan.
  const db = makeTx({
    buds: [
      { budId: "bud_legacy", createdByUserId: "user-1", accentColor: null, createdAt: new Date("2026-01-01"), deletedAt: null },
      { budId: "bud_pink", createdByUserId: "user-1", accentColor: PINK, createdAt: new Date("2026-02-01"), deletedAt: null },
    ],
  });
  const bud = await createBud(db.tx, { owner: "user-1", name: "Third" });

  assert.equal(bud.accentColor, CYAN);
  assert.match(bud.budId, /^bud_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.deepEqual([bud.name, bud.createdByUserId, bud.tenantId, bud.originMachineId], ["Third", "user-1", null, null]);
  assert.equal(db.buds.length, 3);
  assert.deepEqual(db.grants, [], "a Bud created with no machine has no grant");

  // The one just created now counts: the next is purple.
  assert.equal((await createBud(db.tx, { owner: "user-1", name: "Fourth" })).accentColor, BUD_ACCENT_PALETTE[3]);
});

test("createBud ignores other owners' Buds and the owner's deleted Buds when picking the accent", async () => {
  const db = makeTx({
    buds: [
      { budId: "bud_theirs", createdByUserId: "user-other", accentColor: PINK, createdAt: new Date("2026-01-01"), deletedAt: null },
      { budId: "bud_gone", createdByUserId: "user-1", accentColor: PINK, createdAt: new Date("2026-01-02"), deletedAt: new Date("2026-03-01") },
    ],
  });
  assert.equal((await createBud(db.tx, { owner: "user-1", name: "First" })).accentColor, PINK);
  assert.equal((await createBud(db.tx, { owner: "user-1", name: "Second" })).accentColor, ORANGE);
});

test("createBud keeps an explicit accent colour", async () => {
  const db = makeTx();
  const bud = await createBud(db.tx, { owner: "user-1", name: "Chosen", accentColor: "oklch(0.7 0.2 10)" });
  assert.equal(bud.accentColor, "oklch(0.7 0.2 10)");
});

test("createBud with a machine records it as the origin and grants it as the default", async () => {
  const db = makeTx();
  const machineId = asMachineId("m_one");
  const bud = await createBud(db.tx, { owner: "user-1", name: "Studio", tenantId: "tenant-1", machineId });

  assert.equal(bud.originMachineId, machineId);
  assert.equal(bud.tenantId, "tenant-1");
  assert.deepEqual(db.grants, [{
    budId: bud.budId, machineId, isDefault: true, tenantId: "tenant-1", createdByUserId: "user-1",
  }]);
});

const LIVE_BUD = { budId: "bud_mine", createdByUserId: "user-1", tenantId: "tenant-1", deletedAt: null };

test("grantMachine makes a Bud's first machine its default and a later one not", async () => {
  const db = makeTx({ buds: [LIVE_BUD, { ...LIVE_BUD, budId: "bud_second" }] });
  const budId = asBudId("bud_mine");

  assert.equal(await grantMachine(db.tx, { owner: "user-1", budId, machineId: asMachineId("m_one") }), true);
  assert.equal(await grantMachine(db.tx, { owner: "user-1", budId, machineId: asMachineId("m_two") }), true);

  assert.deepEqual(db.grants, [
    { budId: "bud_mine", machineId: "m_one", isDefault: true, tenantId: "tenant-1", createdByUserId: "user-1" },
    { budId: "bud_mine", machineId: "m_two", isDefault: false, tenantId: "tenant-1", createdByUserId: "user-1" },
  ]);
  // The Bud row is locked for each grant, so two concurrent grants cannot both become the default.
  assert.deepEqual(db.locks, ["update", "update"]);

  // Another Bud's default is its own: the same machine is that Bud's first.
  assert.equal(await grantMachine(db.tx, { owner: "user-1", budId: asBudId("bud_second"), machineId: asMachineId("m_two") }), true);
  assert.deepEqual(db.grants[2], { budId: "bud_second", machineId: "m_two", isDefault: true, tenantId: "tenant-1", createdByUserId: "user-1" });
});

test("grantMachine becomes the default when the Bud has machines but no default", async () => {
  const db = makeTx({ buds: [LIVE_BUD], grants: [{ budId: "bud_mine", machineId: "m_one", isDefault: false }] });
  assert.equal(await grantMachine(db.tx, { owner: "user-1", budId: asBudId("bud_mine"), machineId: asMachineId("m_two") }), true);
  assert.equal(db.grants[1]?.isDefault, true);
});

test("grantMachine does nothing when the grant already exists", async () => {
  const existing = { budId: "bud_mine", machineId: "m_one", isDefault: false, tenantId: "tenant-1", createdByUserId: "user-1" };
  const db = makeTx({
    buds: [LIVE_BUD],
    grants: [existing, { budId: "bud_mine", machineId: "m_two", isDefault: true, tenantId: "tenant-1", createdByUserId: "user-1" }],
  });

  assert.equal(await grantMachine(db.tx, { owner: "user-1", budId: asBudId("bud_mine"), machineId: asMachineId("m_one") }), true);
  assert.equal(db.grants.length, 2);
  assert.deepEqual(db.grants[0], existing, "the existing grant is not rewritten");
});

test("grantMachine returns false and inserts nothing for another owner's, a deleted or an unknown Bud", async () => {
  const db = makeTx({
    buds: [
      { ...LIVE_BUD, budId: "bud_theirs", createdByUserId: "user-other" },
      { ...LIVE_BUD, budId: "bud_gone", deletedAt: new Date("2026-03-01") },
      LIVE_BUD,
    ],
  });

  for (const budId of ["bud_theirs", "bud_gone", "bud_missing"]) {
    assert.equal(await grantMachine(db.tx, { owner: "user-1", budId: asBudId(budId), machineId: asMachineId("m_one") }), false, budId);
  }
  assert.deepEqual(db.grants, []);
});
