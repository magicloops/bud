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
  machines: ReadonlyArray<{ machineId: MachineId; name: string; os: string; online: boolean; isDefault: boolean; mirrorState?: string; lastSeenAt?: Date | null }>;
}): AgentEnvironmentSnapshot {
  const machines: AgentEnvironmentMachine[] = args.machines.map(machine => ({
    machine_id: machine.machineId, name: machine.name, os: machine.os,
    status: machine.online ? "online" : "offline", is_default: machine.isDefault,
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
  return `${machine.name} (${machine.os}, ${machine.status}${machine.is_default ? ", default" : ""}${machine.mirror_state ? ", skill mirror " + machine.mirror_state : ""})`;
}

export function buildAgentEnvironmentInstruction(
  environment: AgentEnvironmentSnapshot,
): string | null {
  if (environment.mode === "no_machine") {
    return [
      "This Bud has no machine connected yet.",
      "You cannot run commands, inspect terminal state, open local web views, read files or use proxy features, because there is no machine to do them on.",
      "You may still use the tools that need no machine, including asking the user structured questions.",
      "Do not claim to have used a machine or observed any machine's state.",
      "If the user asks for work that needs a machine, say that this Bud has none yet and that they can add one from the Bud's settings.",
      "If the request does not need a machine, answer normally.",
    ].join(" ");
  }
  const others = environment.machines.filter(machine => !machine.is_default);
  if (environment.mode === "machine_offline") {
    const online = others.filter(machine => machine.status === "online");
    if (online.length > 0) {
      // The default machine is down but the Bud can still work elsewhere.
      return [
        "This Bud's default machine is currently offline.",
        `Its machines: ${environment.machines.map(describeMachine).join("; ")}.`,
        "Terminal tools still work on the machines that are online: open a terminal on one with terminal_open and its `machine` name.",
        "A terminal on an offline machine, local web views and the browser are unavailable until that machine reconnects.",
        "Do not claim to have used a machine that is offline or observed its current state.",
      ].join(" ");
    }
    return [
      "This Bud's machine is currently offline.",
      "You cannot inspect terminal state, run commands, open local web views, read files from the machine, or use proxy features while it is offline.",
      "You may still use available non-device tools, including asking the user structured questions.",
      "Do not claim to have used the machine or observed current device state.",
      "If the user asks for device work, explain that machine tools are unavailable and help them reconnect or describe what you would do once the machine is online.",
      "If the request does not require the machine, answer normally.",
    ].join(" ");
  }
  // Avoid a separate runtime note for a healthy single machine.
  if (others.length === 0) {
    const state = environment.machines[0]?.mirror_state;
    return state && state !== "ready" ? "Skill mirror " + state + ". Check skill_load before running scripts." : null;
  }
  return [
    `This Bud can use several machines: ${environment.machines.map(describeMachine).join("; ")}.`,
    "Tools that name no machine use the default one. To work on another, open a terminal there with terminal_open and its `machine` name; a terminal stays on the machine it was opened on.",
    "A call against an offline machine fails for that call only.",
  ].join(" ");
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
