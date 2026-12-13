import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { db, type Database } from "../db/client.js";
import { budMachineTable, budTable, machineTable, threadTable, type BudId, type MachineId } from "../db/schema.js";

type Reader = Pick<Database, "select">;
export type GrantedMachine = typeof machineTable.$inferSelect & { isDefault: boolean; mirrorState?: string };

/**
 * A Bud reaches a machine only through a grant (`bud_machine`). Every query
 * here also matches the machine's owner to the Bud's owner, so a grant row
 * left behind by a bug could not hand out another user's machine.
 */
export async function listGrantedMachines(budId: BudId, database: Reader = db): Promise<GrantedMachine[]> {
  const rows = await database.select({ machine: machineTable, isDefault: budMachineTable.isDefault, mirror: budMachineTable.mirror, head: budTable.contentCommit })
    .from(budMachineTable)
    .innerJoin(budTable, eq(budTable.budId, budMachineTable.budId))
    .innerJoin(machineTable, and(eq(machineTable.machineId, budMachineTable.machineId),
      eq(machineTable.createdByUserId, budTable.createdByUserId), isNull(machineTable.deletedAt)))
    .where(eq(budMachineTable.budId, budId))
    .orderBy(desc(budMachineTable.isDefault), asc(budMachineTable.createdAt), asc(budMachineTable.machineId));
  return rows.map(row => ({ ...row.machine, isDefault: row.isDefault, ...(row.mirror ? { mirrorState: row.mirror.state === "ready" && row.mirror.current !== row.head ? "syncing" : row.mirror.state } : {}) }));
}

/** The machine a Bud's tools use when a call names none. Null when the Bud has no machine. */
export async function getDefaultMachine(budId: BudId, database: Reader = db): Promise<GrantedMachine | null> {
  const machines = await listGrantedMachines(budId, database);
  return machines.find(machine => machine.isDefault) ?? null;
}

export async function getDefaultMachineId(budId: BudId, database: Reader = db): Promise<MachineId | null> {
  return (await getDefaultMachine(budId, database))?.machineId ?? null;
}

/**
 * The one check for "this thread may use this machine": the thread exists, its
 * Bud holds a grant to the machine, and thread, Bud and machine share an owner.
 * Returns the machine, or null. Call it wherever a thread touches a machine.
 */
export async function getThreadMachine(threadId: string, machineId: MachineId,
  database: Reader = db): Promise<typeof machineTable.$inferSelect | null> {
  const [row] = await database.select({ machine: machineTable })
    .from(threadTable)
    .innerJoin(budTable, and(eq(budTable.budId, threadTable.budId), eq(budTable.createdByUserId, threadTable.createdByUserId)))
    .innerJoin(budMachineTable, and(eq(budMachineTable.budId, budTable.budId), eq(budMachineTable.machineId, machineId)))
    .innerJoin(machineTable, and(eq(machineTable.machineId, budMachineTable.machineId),
      eq(machineTable.createdByUserId, budTable.createdByUserId), isNull(machineTable.deletedAt)))
    .where(and(eq(threadTable.threadId, threadId), isNull(threadTable.deletedAt)))
    .limit(1);
  return row?.machine ?? null;
}

export async function threadMayUseMachine(threadId: string, machineId: MachineId, database: Reader = db): Promise<boolean> {
  return (await getThreadMachine(threadId, machineId, database)) !== null;
}

/**
 * The default machine of the thread's Bud, under the same conditions as
 * `getThreadMachine`: the thread is not deleted and shares an owner with its
 * Bud and the machine. Null otherwise, and when the Bud has no default.
 */
export async function getDefaultMachineForThread(threadId: string, database: Reader = db): Promise<GrantedMachine | null> {
  const [row] = await database.select({ machine: machineTable })
    .from(threadTable)
    .innerJoin(budTable, and(eq(budTable.budId, threadTable.budId), eq(budTable.createdByUserId, threadTable.createdByUserId)))
    .innerJoin(budMachineTable, and(eq(budMachineTable.budId, budTable.budId), eq(budMachineTable.isDefault, true)))
    .innerJoin(machineTable, and(eq(machineTable.machineId, budMachineTable.machineId),
      eq(machineTable.createdByUserId, budTable.createdByUserId), isNull(machineTable.deletedAt)))
    .where(and(eq(threadTable.threadId, threadId), isNull(threadTable.deletedAt)))
    .limit(1);
  return row ? { ...row.machine, isDefault: true } : null;
}
