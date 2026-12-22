import type { CanonicalMessage } from "../llm/index.js";
import type { MessageSource } from "./conversation-loader.js";
import type { BudId, MachineId } from "../db/schema.js";

/**
 * `normal`: the Bud's default machine is online. `machine_offline`: it has a
 * default machine and that machine is disconnected. `no_machine`: the Bud has
 * been granted no machine at all, which is how a new Bud starts.
 */
export type AgentEnvironmentMode = "normal" | "machine_offline" | "no_machine";

export type AgentToolAvailability = "available" | "unavailable";

export type AgentEnvironmentTools = {
  terminal: AgentToolAvailability;
  web_view: AgentToolAvailability;
  ask_user_questions: AgentToolAvailability;
};

export type AgentEnvironmentMachine = {
  machine_id: MachineId;
  name: string;
  os: string;
  status: "online" | "offline";
  is_default: boolean;
  mirror_state?: string;
  cli_available?: boolean;
  last_seen_at: string | null;
};

export type AgentEnvironmentSnapshot = {
  mode: AgentEnvironmentMode;
  bud_id: BudId;
  /** The Bud's default machine: where tools run when a call names none. */
  machine_id: MachineId | null;
  machine_status: "online" | "offline" | "none";
  reason: "machine_disconnected" | "no_machine" | null;
  last_seen_at: string | null;
  /** Every machine granted to the Bud, default first. */
  machines: AgentEnvironmentMachine[];
  tools: AgentEnvironmentTools;
};

export function buildAgentEnvironmentSnapshot(args: {
  budId: BudId;
  machines: ReadonlyArray<{ machineId: MachineId; name: string; os: string; online: boolean; isDefault: boolean; cliAvailable?: boolean; mirrorState?: string; lastSeenAt?: Date | null }>;
}): AgentEnvironmentSnapshot {
  const machines: AgentEnvironmentMachine[] = args.machines.map(machine => ({
    machine_id: machine.machineId, name: machine.name, os: machine.os,
    status: machine.online ? "online" : "offline", is_default: machine.isDefault,
    ...(machine.online && machine.cliAvailable !== undefined ? { cli_available: machine.cliAvailable } : {}),
    ...(machine.mirrorState ? { mirror_state: machine.online ? machine.mirrorState : 'offline' } : {}),
    last_seen_at: machine.lastSeenAt?.toISOString() ?? null,
  }));
  const fallback = machines.find(machine => machine.is_default) ?? null;
  const mode: AgentEnvironmentMode = !fallback ? "no_machine" : fallback.status === "online" ? "normal" : "machine_offline";
  return {
    mode,
    bud_id: args.budId,
    machine_id: fallback?.machine_id ?? null,
    machine_status: fallback?.status ?? "none",
    reason: mode === "normal" ? null : mode === "no_machine" ? "no_machine" : "machine_disconnected",
    last_seen_at: fallback?.last_seen_at ?? null,
    machines,
    tools: buildAgentEnvironmentTools(machines),
  };
}

/**
 * Terminal tools work on any granted machine that is online: a call against
 * one that is offline fails for that call only. Web views run on the default
 * machine, so they follow it alone.
 */
export function buildAgentEnvironmentTools(
  machines: ReadonlyArray<Pick<AgentEnvironmentMachine, "status" | "is_default">>,
): AgentEnvironmentTools {
  return {
    terminal: machines.some(machine => machine.status === "online") ? "available" : "unavailable",
    web_view: machines.some(machine => machine.is_default && machine.status === "online") ? "available" : "unavailable",
    ask_user_questions: "available",
  };
}

function describeMachine(machine: AgentEnvironmentMachine): string {
  const details = [machine.os, machine.status];
  if (machine.is_default) details.push("default");
  if (machine.cli_available === false) details.push("Bud CLI unavailable");
  if (machine.mirror_state) details.push("skill mirror " + machine.mirror_state);
  if (machine.status === "offline" && machine.last_seen_at) details.push("last seen " + machine.last_seen_at);
  // Names are chosen by owners. Keep control characters inside the label.
  return machine.name.replace(/[\x00-\x1f\x7f]/g, " ") + " (" + details.join(", ") + ")";
}

export function buildAgentEnvironmentInstruction(environment: AgentEnvironmentSnapshot): string | null {
  const { machines, mode } = environment;
  if (mode === "no_machine") {
    return "This Bud has no machine connected yet. Answer normally when possible. For device work, help the owner grant or connect a machine in Bud settings. No terminal, local files, browser or preview is available.";
  }
  const notes: string[] = [];
  const inventory = machines.map(describeMachine).join("; ");
  if (mode === "machine_offline") {
    if (environment.tools.terminal === "available") {
      notes.push("This Bud's default machine is currently offline. Its machines: " + inventory + ".",
        "Use terminal_open with an online machine's name only for independent work. Check personal-data permissions there. Keep local URLs, previews and browser work on the default.");
    } else {
      notes.push("This Bud's machine is currently offline. Last known machines: " + inventory + ".",
        "Answer general questions normally. Terminal and local work must wait.");
    }
    notes.push("Do not claim current observations. For reconnect help, have the owner run bud status on that machine under the original account and configuration, then bud start if stopped or bud doctor if still disconnected.");
  } else if (machines.length > 1) {
    notes.push("This Bud can use several machines: " + inventory + ".",
      "Use terminal_open with a machine name for another machine. Existing terminals stay on their original machine. Browser and web views require the default.");
  } else {
    const mirror = machines[0]?.mirror_state;
    if (mirror && mirror !== "ready") notes.push("Skill mirror " + mirror + ". Check skill_load before running scripts.");
  }
  if (machines.some(machine => machine.cli_available === false)) {
    notes.push("An online machine lacks the required Bud CLI. Ordinary shell work can continue. Use a matching daemon and CLI, restart the daemon and try a fresh terminal. Preserve existing shells.");
  }
  return notes.join(" ") || null;
}

/** The runtime (developer-style) system messages for the current environment; empty when nothing applies. */
export function buildRuntimeInstructionMessages(
  environment: AgentEnvironmentSnapshot,
): CanonicalMessage[] {
  const instruction = buildAgentEnvironmentInstruction(environment);
  return instruction ? [{ role: "system", content: instruction }] : [];
}

/**
 * Insert runtime instructions right after the base system prompt (or at the
 * front when there is none), keeping the provenance side-channel aligned.
 * `applyRuntimeInstructions` uses the same placement;
 * the model-view endpoint uses this variant so it can label the messages.
 */
export function applyRuntimeInstructionsWithSources(
  conversation: CanonicalMessage[],
  sources: MessageSource[],
  environment: AgentEnvironmentSnapshot,
): { messages: CanonicalMessage[]; sources: MessageSource[] } {
  const runtimeMessages = buildRuntimeInstructionMessages(environment);
  if (runtimeMessages.length === 0) {
    return { messages: conversation, sources };
  }
  const runtimeSources: MessageSource[] = runtimeMessages.map(() => ({ kind: "runtime_instruction" }));
  const [first, ...rest] = conversation;
  const [firstSource, ...restSources] = sources;
  if (first?.role === "system" && firstSource) {
    return {
      messages: [first, ...runtimeMessages, ...rest],
      sources: [firstSource, ...runtimeSources, ...restSources],
    };
  }
  return {
    messages: [...runtimeMessages, ...conversation],
    sources: [...runtimeSources, ...sources],
  };
}

export function applyRuntimeInstructions(
  conversation: CanonicalMessage[],
  environment: AgentEnvironmentSnapshot,
): CanonicalMessage[] {
  const runtimeMessages = buildRuntimeInstructionMessages(environment);
  if (runtimeMessages.length === 0) return conversation;
  const [first, ...rest] = conversation;
  if (first?.role === "system") {
    return [first, ...runtimeMessages, ...rest];
  }
  return [...runtimeMessages, ...conversation];
}
