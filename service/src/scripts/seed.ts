import "dotenv/config";
import { eq } from "drizzle-orm";
import { createBud } from "../buds/repository.js";
import { db, pool } from "../db/client.js";
import { asMachineId, budMachineTable, machineTable } from "../db/schema.js";

/**
 * Seeds one machine for local development, and a Bud that can use it.
 *
 * A machine must have an owner, so the seed needs a user id:
 * `SEED_OWNER_USER_ID`, or `DEV_BUD_TOKEN_BYPASS_OWNER` (the user that
 * dev-enrolled machines belong to). Re-running updates the machine in place
 * and leaves its owner and its Buds alone.
 */
async function main() {
  const owner = process.env.SEED_OWNER_USER_ID ?? process.env.DEV_BUD_TOKEN_BYPASS_OWNER;
  if (!owner) {
    throw new Error(
      "Set SEED_OWNER_USER_ID (or DEV_BUD_TOKEN_BYPASS_OWNER) to the id of the user who owns the seeded machine",
    );
  }

  const machineId = asMachineId(process.env.SEED_MACHINE_ID ?? "m_dev_seed");
  const name = process.env.SEED_MACHINE_NAME ?? "dev-seed";
  const device = {
    name,
    os: process.env.SEED_MACHINE_OS ?? "linux",
    arch: process.env.SEED_MACHINE_ARCH ?? "x86_64",
    version: "0.0.1",
  };
  const now = new Date();

  const seeded = await db.transaction(async (tx) => {
    const [machine] = await tx
      .insert(machineTable)
      .values({ machineId, ...device, status: "offline", lastSeenAt: now, createdByUserId: owner })
      .onConflictDoUpdate({ target: machineTable.machineId, set: { ...device, lastSeenAt: now } })
      .returning({ owner: machineTable.createdByUserId });
    if (!machine) {
      throw new Error("machine_insert_failed");
    }

    // A machine no Bud can use is invisible in the product, so a machine with
    // no grant gets a Bud of its own (the same rule as device claim).
    const [granted] = await tx
      .select({ budId: budMachineTable.budId })
      .from(budMachineTable)
      .where(eq(budMachineTable.machineId, machineId))
      .limit(1);
    const budId = granted?.budId ?? (await createBud(tx, { owner: machine.owner, name, machineId })).budId;
    return { owner: machine.owner, budId };
  });

  process.stdout.write(
    [
      "Seed complete:",
      `- Machine ID: ${machineId}`,
      `- Bud ID: ${seeded.budId}`,
      `- Owner: ${seeded.owner}`,
      "- Enrollment tokens are disabled; use device claim for normal onboarding",
      ...(process.env.DEV_BUD_TOKEN_BYPASS
        ? [`- DEV_BUD_TOKEN_BYPASS is configured for local-only enrollment`]
        : []),
    ].join("\n") + "\n"
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
