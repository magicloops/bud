import "dotenv/config";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { Pool } from "pg";
import { getMigrations } from "better-auth/db/migration";
import { createAuthOptions } from "../auth/auth.js";

const defaultUrl = "postgres://postgres:postgres@localhost:5432/bud";
const databaseUrl = process.env.DATABASE_URL ?? defaultUrl;

async function ensureAuthFoundation() {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    options: "-c search_path=auth",
  });

  try {
    await pool.query('CREATE SCHEMA IF NOT EXISTS "auth"');
    const migrations = await getMigrations(createAuthOptions(pool));
    await migrations.runMigrations();
  } finally {
    await pool.end();
  }
}

async function runDrizzlePush() {
  await new Promise<void>((resolve, reject) => {
    const command = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const child = spawn(command, ["exec", "drizzle-kit", "push"], {
      stdio: "inherit",
      env: process.env,
    });

    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`drizzle-kit push terminated with signal ${signal}`));
        return;
      }

      if ((code ?? 1) !== 0) {
        reject(new Error(`drizzle-kit push exited with code ${code ?? 1}`));
        return;
      }

      resolve();
    });
  });
}

async function main() {
  await ensureAuthFoundation();
  // Only the initial 6a upgrade can carry forward pre-existing service grants.
  const setup = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const [prior] = (await setup.query("select to_regclass('bud_data_grant') as policies")).rows;
    await runDrizzlePush();
    if (!prior.policies && (await setup.query("select to_regclass('bud_data_grant') as policies")).rows[0].policies) {
      const access = await readFile(new URL("../../drizzle/migrations/0096_bud_data_access.sql", import.meta.url), "utf8");
      const seed = access.indexOf("INSERT INTO bud_data_grant");
      if (seed < 0) throw new Error("Missing service grant backfill in 0096");
      await setup.query(access.slice(seed));
    }
  } finally {
    await setup.end();
  }
  // Drizzle push creates tables but cannot express the PostgreSQL triggers
  // that invalidate CLI authority. Keep a single source with deploys.
  const migration = await readFile(new URL("../../drizzle/migrations/0091_terminal_cli.sql", import.meta.url), "utf8");
  const marker = "-- Terminal CLI triggers.";
  const start = migration.indexOf(marker);
  if (start < 0) throw new Error("Missing CLI generation triggers in 0091");
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    if ((await pool.query("select to_regclass('terminal_cli_epoch') as installed")).rows[0].installed) {
      await pool.query(migration.slice(start));
      // Drizzle push creates checks on fresh tables but can miss changed
      // expressions on an existing table. Reuse the checked-in upgrade.
      const installed = await pool.query(`
        select count(*)::int as old_checks from pg_constraint
        where conrelid = 'terminal_cli_action'::regclass
          and to_regclass('google_agent_task') is not null
          and conname in ('cli_action_state','cli_action_operation')
          and pg_get_constraintdef(oid) not like '%automation.list%'`);
      if (installed.rows[0].old_checks > 0) {
        const upgrade = await readFile(new URL("../../drizzle/migrations/0102_cli_automations.sql", import.meta.url), "utf8");
        const statements = upgrade.split("--> statement-breakpoint")
          .filter(part => part.trim().startsWith('ALTER TABLE "terminal_cli_action"'));
        if (statements.length !== 4) throw new Error("Missing CLI automation checks in 0102");
        // One simple query with multiple statements runs atomically in PostgreSQL.
        await pool.query(statements.join("\n"));
      }
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
