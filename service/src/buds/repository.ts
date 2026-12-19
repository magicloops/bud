import { and, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { assignBudAccentColor } from "../bud-accent.js";
import type { Database } from "../db/client.js";
import { asBudId, budMachineTable, budTable, type BudId, type MachineId } from "../db/schema.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Bud = typeof budTable.$inferSelect;

export const BUD_NAME_MAX_LENGTH = 120;
/** What a Bud is called when nobody has named it: an account's first Bud, or one created with no name. */
export const FIRST_BUD_NAME = "Bud";
export const newBudId = (): BudId => asBudId(`bud_${ulid()}`);

/**
 * Create a Bud for `owner`, optionally granting it one machine as its default.
 * The caller has already established that `owner` owns `machineId`; the grant's
 * composite foreign keys refuse it otherwise.
 *
 * The accent is the next free palette colour among the owner's other Buds, so
 * it matches what the list would have shown positionally.
 */
export async function createBud(tx: Transaction, input: {
  owner: string;
  name: string;
  tenantId?: string | null;
  machineId?: MachineId | null;
  accentColor?: string | null;
  createdByThreadId?: string | null;
  listed?: boolean;
}): Promise<Bud> {
  const others = await tx.select({ budId: budTable.budId, accentColor: budTable.accentColor, createdAt: budTable.createdAt })
    .from(budTable).where(and(eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt)));
  const [bud] = await tx.insert(budTable).values({
    budId: newBudId(),
    name: input.name,
    accentColor: input.accentColor ?? assignBudAccentColor(others),
    originMachineId: input.machineId ?? null,
    createdByThreadId: input.createdByThreadId ?? null,
    listed: input.listed ?? true,
    tenantId: input.tenantId ?? null,
    createdByUserId: input.owner,
  }).returning();
  if (!bud) throw new Error("bud_insert_failed");
  if (input.machineId) {
    await tx.insert(budMachineTable).values({ budId: bud.budId, machineId: input.machineId, isDefault: true,
      tenantId: input.tenantId ?? null, createdByUserId: input.owner });
  }
  return bud;
}

/** "Bud" becomes "Bud copy", then "Bud copy 2", …, within the name limit. */
export function cloneName(source: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? " copy" : ` copy ${n}`;
    const name = `${source.slice(0, BUD_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!used.has(name)) return name;
  }
}

/**
 * Clone a Bud: a new Bud with what the source has now. It copies the name
 * (suffixed), colour, default model, content (BUD.md and skills, with their
 * history) and machine grants, including which grant is the default, and
 * records where it came from. Threads are not copied, and
 * the two Buds change independently afterwards.
 *
 * Returns null when `owner` has no such live Bud.
 */
export async function cloneBud(tx: Transaction, input: {
  owner: string;
  sourceBudId: BudId;
  createdByThreadId?: string | null;
  listed?: boolean;
}): Promise<Bud | null> {
  const [source] = await tx.select().from(budTable)
    .where(and(eq(budTable.budId, input.sourceBudId), eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt)))
    .for("share").limit(1);
  if (!source) return null;
  const others = await tx.select({ name: budTable.name }).from(budTable)
    .where(and(eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt)));
  const [bud] = await tx.insert(budTable).values({
    budId: newBudId(),
    name: cloneName(source.name, others.map(other => other.name)),
    accentColor: source.accentColor,
    // No legacy messages to resolve: the clone has no threads yet.
    originMachineId: null,
    defaultModelId: source.defaultModelId,
    defaultReasoningEffort: source.defaultReasoningEffort,
    clonedFromBudId: source.budId,
    // Content packs are keyed by commit, so the clone shares its source's
    // history without a copy. The first change to either writes a new pack.
    contentCommit: source.contentCommit,
    createdByThreadId: input.createdByThreadId ?? null,
    listed: input.listed ?? true,
    tenantId: source.tenantId,
    createdByUserId: input.owner,
  }).returning();
  if (!bud) throw new Error("bud_insert_failed");
  // Keep every copied grant current through the clone commit, including
  // grants other than the terminal's own machine.
  const grants = await tx.select().from(budMachineTable).where(and(
    eq(budMachineTable.budId, source.budId), eq(budMachineTable.createdByUserId, input.owner),
  )).for("share");
  if (grants.length) {
    await tx.insert(budMachineTable).values(grants.map(grant => ({ budId: bud.budId, machineId: grant.machineId,
      isDefault: grant.isDefault, tenantId: grant.tenantId, createdByUserId: input.owner })));
  }
  return bud;
}

/**
 * Grant `machineId` to `budId`, both already known to belong to `owner`. A
 * Bud's first machine becomes its default; a later one does not displace it.
 * Does nothing if the grant exists. Returns false when the owner has no such
 * live Bud.
 */
export async function grantMachine(tx: Transaction, input: { owner: string; budId: BudId; machineId: MachineId }): Promise<boolean> {
  const [bud] = await tx.select({ budId: budTable.budId, tenantId: budTable.tenantId }).from(budTable)
    .where(and(eq(budTable.budId, input.budId), eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt)))
    .for("update").limit(1);
  if (!bud) return false;
  const grants = await tx.select({ machineId: budMachineTable.machineId, isDefault: budMachineTable.isDefault })
    .from(budMachineTable).where(eq(budMachineTable.budId, bud.budId));
  if (grants.some(grant => grant.machineId === input.machineId)) return true;
  await tx.insert(budMachineTable).values({ budId: bud.budId, machineId: input.machineId,
    isDefault: !grants.some(grant => grant.isDefault), tenantId: bud.tenantId, createdByUserId: input.owner });
  return true;
}
