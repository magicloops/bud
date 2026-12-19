import { and, eq, isNull, sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import type { Database } from "../db/client.js";
import { budMachineTable as grants, machineTable, terminalSessionTable as terminals, type MirrorReport } from "../db/schema.js";
import { getThreadMachine } from "../machines/grants.js";
import { supportsTerminalCli } from "../agent/cli-version.js";
import type { ParsedSkill } from "./skill.js";

type Caller = { threadId: string; ownerUserId: string; invocationId: string };
type Machine = { machine_id: string; name: string; is_default: boolean; capabilities: Record<string, unknown>;
  mirror: MirrorReport | null; transport: string | null; selected: boolean };

export function contentDir(capabilities: Record<string, unknown>, budId: string) {
  const support = capabilities.bud_mirror as {version?: number; base_dir?: string} | undefined;
  return support?.version === 1 && typeof support.base_dir === "string" && support.base_dir.startsWith("/")
    ? support.base_dir.replace(/\/$/, "") + "/buds/" + budId : null;
}

async function targets(database: Database, caller: Caller, budId: string, handle?: string) {
  // Match TerminalSessionStore.openTerminal, including the first shell on a fork.
  return (await database.execute<Machine>(sql`
    select g.machine_id,m.name,g.is_default,m.capabilities,g.mirror,
      (select case when status='active' and closed_at is null then transport_session_id end from transport_session
       where machine_id=g.machine_id and transport_kind in ('websocket','h2_grpc')
       order by connected_at desc,transport_session_id desc limit 1) transport,
      case when s.session_id is not null then s.machine_id=g.machine_id
        when ${handle ?? null}::text is not null then false
        when t.fork_terminal_machine_id is not null and not exists(select 1 from terminal_session where thread_id=t.thread_id)
          and exists(select 1 from bud_machine where bud_id=g.bud_id and machine_id=t.fork_terminal_machine_id)
          then t.fork_terminal_machine_id=g.machine_id
        else g.is_default end as selected
    from thread t join bud b on b.bud_id=t.bud_id and b.created_by_user_id=t.created_by_user_id
    join bud_machine g on g.bud_id=b.bud_id and g.created_by_user_id=b.created_by_user_id
    join machine m on m.machine_id=g.machine_id and m.created_by_user_id=g.created_by_user_id
    left join terminal_session s on s.thread_id=t.thread_id and s.created_by_user_id=t.created_by_user_id and s.closed_at is null
      and ${handle ? sql`s.handle=${handle}` : sql`s.is_default`}
    where t.thread_id=${caller.threadId} and t.created_by_user_id=${caller.ownerUserId} and b.bud_id=${budId}
      and t.deleted_at is null and b.deleted_at is null and m.deleted_at is null order by g.is_default desc,g.machine_id`)).rows;
}

function state(m: Machine | undefined, commit: string | null, pinned: boolean): string {
  if (!m) return "no_machine";
  if (!m.transport) return "offline";
  if (!contentDir(m.capabilities, "")) return "unsupported";
  const report = m.mirror;
  if (!report || report.transport !== m.transport) return "syncing";
  if (report.state !== "ready") return report.state;
  return commit && (pinned ? report.held.includes(commit) : report.current === commit) ? "ready" : "syncing";
}

export async function paths(database: Database, caller: Caller, budId: string, commit: string | null, pinned: boolean,
  skill?: ParsedSkill, terminal?: string) {
  if (skill && commit) {
    await database.execute(sql`insert into bud_commit_hold(thread_id,bud_id,"commit",created_by_user_id,tenant_id)
      select t.thread_id,t.bud_id,${commit},t.created_by_user_id,t.tenant_id from thread t
      join agent_invocation i on i.thread_id=t.thread_id and i.bud_id=t.bud_id and i.created_by_user_id=t.created_by_user_id
      where t.thread_id=${caller.threadId} and i.id=${caller.invocationId} and t.bud_id=${budId}
        and t.created_by_user_id=${caller.ownerUserId} and t.deleted_at is null
      on conflict(thread_id,"commit") do update set last_used_at=now()`);
  }
  const until = Date.now() + 15_000;
  let all = await targets(database, caller, budId, terminal);
  let machine = all.find(m => m.selected);
  const original = machine?.machine_id;
  while (skill && machine && state(machine, commit, true) === "syncing" && Date.now() < until) {
    await sleep(250);
    all = await targets(database, caller, budId, terminal);
    machine = all.find(m => m.selected && m.machine_id === original);
  }
  if (machine && !await getThreadMachine(caller.threadId, machine.machine_id, database)) machine = undefined;
  const status = terminal && !machine ? "terminal_unavailable" : state(machine, commit, pinned);
  const dir = (machine && contentDir(machine.capabilities, budId)) || "~/.bud/buds/" + budId;
  const prefix = pinned && commit ? "commits/" + commit : "current";
  const machinePath = (path: string) => dir + "/" + prefix + "/" + path;
  const onMachine = status === "ready";
  const summary = { machine: machine?.name ?? null, on_machine: onMachine, mirror_state: status,
    ...(status === "failed" ? { mirror_error: machine?.mirror?.error } : {}) };
  const machines = all.map(m => ({ machine: m.name, state: state(m, commit, pinned) }));
  if (!skill || !commit) return { machinePath, summary, machines };
  const cli = machine?.capabilities.cli as {version: number; operations: string[]} | undefined;
  const missing = (skill.cli ?? []).filter(op => !supportsTerminalCli(cli) || !cli?.operations.includes(op) ||
    (!machine?.is_default && /^(web_view|browser)\./.test(op)));
  const unmet = onMachine ? machine?.mirror?.unmet[commit]?.[skill.name] ?? [] : skill.requires ?? [];
  const ready = onMachine && !unmet.length && !missing.length;
  const path = "skills/" + skill.name;
  return { machinePath, machines, summary: { ...summary, terminal: terminal ?? null, ready,
    root: machinePath(path), machine_path: machinePath(path + "/SKILL.md"),
    root_in_terminal: '"$BUD_CONTENT_DIR/' + prefix + "/" + path + '"',
    unmet_requirements: onMachine ? unmet : null, missing_cli_operations: missing,
    ...(skill.compatibility ? {compatibility: skill.compatibility} : {}),
    note: ready ? "Run scripts from this pinned root in the selected terminal. Write output elsewhere. If the path expires, reload the skill."
      : "Do not run scripts yet. Check the machine, mirror and prerequisites, then reload. Instructions and files remain available through bud_read at this commit." } };
}

export async function terminalContentDir(database: Database, sessionId: string) {
  const [row] = await database.select({bud: grants.budId, capabilities: machineTable.capabilities})
    .from(terminals).innerJoin(machineTable, eq(machineTable.machineId, terminals.machineId))
    .innerJoin(grants, and(eq(grants.machineId, terminals.machineId), eq(grants.createdByUserId, terminals.createdByUserId),
      sql`${grants.budId}=(select bud_id from thread where thread_id=${terminals.threadId} and deleted_at is null
        and created_by_user_id=${terminals.createdByUserId})`))
    .where(and(eq(terminals.sessionId, sessionId), isNull(terminals.closedAt), isNull(machineTable.deletedAt))).limit(1);
  return row && contentDir(row.capabilities, row.bud);
}
