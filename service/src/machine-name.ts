/**
 * Machine name resolution (dynamic install names).
 *
 * Daemons request a name (BUD_DEVICE_NAME, defaulting to the machine's
 * short hostname), and the service resolves it against the owning user's
 * other machines: first claim of "host" keeps "host", the next machine with
 * the same hostname becomes "host-2", then "host-3", ...
 *
 * The stability rule matters because `hello` re-sends the RAW requested
 * name on every reconnect: a machine already named "host-2" whose daemon
 * still says "host" must keep "host-2" (not flip back and re-dedupe upward).
 * A genuinely different requested name (the user edited BUD_DEVICE_NAME)
 * re-resolves fresh, so renames keep working.
 *
 * A Bud's name is separate: it starts as its first machine's name and is
 * then the user's to change.
 */

import { and, eq, isNull } from "drizzle-orm";
import { db } from "./db/client.js";
import { machineTable } from "./db/schema.js";
import type { MachineId } from "./db/schema.js";

export const MACHINE_NAME_MAX_LENGTH = 120;

/**
 * Resolve the stored name for a connected Bud's hello: unowned Buds (dev
 * bypass enrollment) keep the requested name verbatim; owned Buds resolve
 * against the owner's other Buds with the reconnect stability rule.
 * Shared by the WebSocket and gRPC control gateways.
 */
export async function resolveConnectedMachineName(
  machineId: MachineId,
  requested: string,
  ownerUserId: string | null,
  currentName: string | null,
): Promise<string> {
  if (!ownerUserId) {
    return requested;
  }
  const ownedMachines = await db
    .select({ machineId: machineTable.machineId, name: machineTable.name })
    .from(machineTable)
    // A removed machine's name is free again.
    .where(and(eq(machineTable.createdByUserId, ownerUserId), isNull(machineTable.deletedAt)));
  const takenNames = ownedMachines
    .filter((bud) => bud.machineId !== machineId)
    .map((bud) => bud.name);
  return pickMachineName(requested, takenNames, currentName);
}

function isSuffixedVariant(name: string, base: string): boolean {
  if (!name.startsWith(`${base}-`)) {
    return false;
  }
  const suffix = name.slice(base.length + 1);
  return suffix.length > 0 && /^\d+$/.test(suffix);
}

/**
 * Pick the stored name for a Bud requesting `requested`, given the names of
 * the owner's OTHER Buds (`takenNames` must exclude the Bud itself) and the
 * Bud's current stored name (null for first claim).
 */
export function pickMachineName(
  requested: string,
  takenNames: Iterable<string>,
  currentName?: string | null,
): string {
  const base = (requested.trim() || "bud").slice(0, MACHINE_NAME_MAX_LENGTH);
  const taken = new Set(takenNames);

  if (
    currentName &&
    !taken.has(currentName) &&
    (currentName === base || isSuffixedVariant(currentName, base))
  ) {
    return currentName;
  }

  if (!taken.has(base)) {
    return base;
  }
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = base.slice(0, MACHINE_NAME_MAX_LENGTH - suffix.length) + suffix;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}
