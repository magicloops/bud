import type { GoogleToolName } from "../google/agent-tools.js";
import type { IMessageToolName } from "../messaging/agent-tools.js";
import { isBrowserToolName, type BrowserToolName } from "./browser-tools.js";
import { isWebTool, type WebTool } from "../web-retrieval/contracts.js";
import { isAutomationToolName, type AutomationToolName } from "../personal-data/automation-tool-contracts.js";
import type {
  TerminalIntegration,
  TerminalMode,
  TerminalObservationView,
} from "../terminal/types.js";
import { normalizeTerminalSendKeyName } from "../terminal/types.js";
import { PERSONAL_DATA_TOOLS, type PersonalDataTool } from "../personal-data/tool-names.js";
import { isThreadToolName, type ThreadToolName } from "./thread-tools.js";
import type { ExecutedThreadTool, ThreadToolDirective } from "./thread-tool-executor.js";
import { isBudToolName, type BudToolName } from "./bud-tools.js";
import type { BudToolDirective, ExecutedBudTool } from "./bud-tool-executor.js";
import {
  ASK_USER_QUESTIONS_TOOL,
  type AskUserQuestionsRequest,
  type AskUserQuestionsToolResult,
} from "./user-question-contracts.js";

export type AgentToolCallDirective =
  | { type: "tool_call"; tool: IMessageToolName; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: GoogleToolName; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: BrowserToolName; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: WebTool; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: AutomationToolName; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: "data_request_api_key"; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: "data_source_request"; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: ThreadToolName; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: BudToolName; args: Record<string, unknown>; callId: string }
  | { type: "tool_call"; tool: PersonalDataTool; args: Record<string, unknown>; callId: string }
  | {
      type: "tool_call";
      tool: "terminal.send";
      /** Text to type — a shell command at a prompt, or input for the
       * foreground program. Exactly one of `text` / `key`. */
      text?: string;
      /** Press Enter after `text` (default true). */
      submit?: boolean;
      key?: string;
      /** Handle of the terminal to use (`t2`). Omitted = the thread's default. */
      terminal?: string;
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "terminal.observe";
      lines?: number;
      view?: TerminalObservationView;
      terminal?: string;
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "terminal.wait";
      terminal?: string;
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "terminal.open";
      cwd?: string;
      label?: string;
      /** Name of a machine granted to the thread's Bud. Omitted: its default machine. */
      machine?: string;
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "terminal.close";
      terminal: string;
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "terminal.list";
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "web_view.open";
      targetHost?: "127.0.0.1" | "localhost" | "::1";
      targetPort: number;
      path?: string;
      title?: string;
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "web_view.close";
      proxiedSiteId?: string;
      disable?: boolean;
      callId: string;
    }
  | {
      type: "tool_call";
      tool: "web_view.list";
      callId: string;
    }
  | {
      type: "tool_call";
      tool: typeof ASK_USER_QUESTIONS_TOOL;
      request: AskUserQuestionsRequest;
      callId: string;
    };

/**
 * How a `terminal.wait` resolved. The wait is knobless — the daemon races
 * every fact: `command_finished` / `prompt_ready` / `closed` are exact
 * boundaries; `stalled` means activity during the wait went quiet for the
 * stall window (a TUI question, a finished step — look at the output);
 * `settled` means the terminal was already idle with nothing new;
 * `no_activity` means the visible screen stayed static for the daemon's
 * static cap (~10 s) while a program was open — the long wait budget only
 * covers a CHANGING terminal, so a static one cedes control (the program is
 * most likely idle awaiting input); `timeout` = the service budget expired
 * (call again); `interrupted` = a human interrupted the terminal;
 * `superseded` = a follow-up user message ended the turn. `idle` only
 * arrives from pre-knobless daemons.
 */
export type TerminalWaitOutcome =
  | "settled"
  | "stalled"
  | "no_activity"
  | "command_finished"
  | "prompt_ready"
  | "idle"
  | "closed"
  | "timeout"
  | "interrupted"
  | "superseded";

export type TerminalToolCallDirective = Extract<
  AgentToolCallDirective,
  { tool: "terminal.send" | "terminal.observe" | "terminal.wait" }
>;

/** Opening, closing and listing a thread's terminals (no terminal I/O). */
export type TerminalManageToolCallDirective = Extract<
  AgentToolCallDirective,
  { tool: "terminal.open" | "terminal.close" | "terminal.list" }
>;

export type WebViewToolCallDirective = Extract<
  AgentToolCallDirective,
  { tool: "web_view.open" | "web_view.close" | "web_view.list" }
>;

export type UserQuestionToolCallDirective = Extract<
  AgentToolCallDirective,
  { tool: typeof ASK_USER_QUESTIONS_TOOL }
>;

export type AgentFinalDirective = {
  type: "final";
  status: "succeeded" | "failed";
  message: string;
};

export type AgentDirective = AgentToolCallDirective | AgentFinalDirective;

/** Post-send screen delta captured as proof of what the input changed. */
export type TerminalDeltaSnapshot = {
  changed: boolean;
  text: string;
};

/**
 * Result of one terminal tool execution (proto 0.3 vocabulary).
 *
 * `terminal.send` is the single input tool; the daemon decides the wait
 * (`await:"auto"`) and the result takes one of two shapes:
 * - `kind: "command"` — the text ran as a shell command at a prompt; carries
 *   the daemon-authoritative exit code, duration, and the command's output
 *   slice. `status: "still_running"` means the service wait budget expired
 *   before `command_finished` (normal, not a failure); `status:
 *   "interactive"` means the command launched a program that is now READY
 *   for input (painted + quiet) — `delta` carries the launch proof (what the
 *   program painted: read it before typing into it).
 * - `kind: "interaction_ack"` — the input went to a running program;
 *   dispatch acknowledgement plus a settled screen delta.
 * - `kind: "observation"` — terminal.observe; grid-backed screen/delta/history.
 * - `kind: "wait"` — terminal.wait; blocked on a daemon fact (or the service
 *   budget / a human) and returns the delta observed since the last look.
 */
export type TerminalCallResult = {
  kind: "command" | "interaction_ack" | "observation" | "wait";
  /** Handle of the terminal the call ran in (`t1`). */
  terminal?: string | null;
  /** Session id of that terminal; absent when no terminal could be resolved. */
  sessionId?: string;
  // terminal.send (kind "command")
  /** `input_absorbed`: the text was typed but no shell command started — a
   * foreground program consumed it (or the shell ran nothing). */
  status?: "completed" | "still_running" | "interactive" | "input_absorbed";
  /** `status:"interactive"`: the daemon's readiness verdict for the launched
   * program (§6.7.4) — `ready:false` only when the readiness cap expired. */
  readiness?: { ready: boolean; painted: boolean };
  /** Input gate (§6.7.4): ms the daemon waited for the open program to be
   * ready before typing; `programReady:false` when the cap expired. */
  gatedMs?: number;
  programReady?: boolean;
  commandId?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  // command output / terminal.observe output text
  output?: string;
  outputBytes?: number;
  truncated?: boolean;
  // terminal.send
  dispatched?: boolean;
  /** interaction_ack: when the gesture completed a shell command (settled
   * awaits accept command_finished), its real exit code rides along — the
   * send/run substitutability path for models that pick send at a prompt. */
  interactionExitCode?: number | null;
  textSent?: boolean;
  /** text gestures: whether Enter was pressed after the text (default true). */
  submitted?: boolean;
  keySent?: string | null;
  delta?: TerminalDeltaSnapshot | null;
  // terminal.observe
  view?: TerminalObservationView;
  linesCaptured?: number;
  changed?: boolean;
  // terminal.wait
  waitOutcome?: TerminalWaitOutcome;
  waitedMs?: number;
  /** interaction_ack / command: the daemon exit code when the wait ended on
   * a command_finished (wait) — carried as `exit_code` for the model. */
  waitExitCode?: number | null;
  /** The wait ended because a follow-up user message superseded the turn;
   * the agent loop finishes the turn instead of calling the model again. */
  superseded?: boolean;
  /** The session's OPEN command (started, unfinished) — THE discriminating
   * fact between an idle shell prompt and an inline TUI running under a
   * shell (both report mode "shell"). null/absent = no command running. */
  openCommand?: { commandId: string; runningMs: number } | null;
  // Daemon-observed terminal context facts
  mode?: TerminalMode;
  integration?: TerminalIntegration | null;
  altScreen?: boolean;
  cwd?: string | null;
  /** Model-facing guidance attached to unusual results (still running, etc.). */
  note?: string;
  error?: string;
  errorCode?: AgentToolErrorCode;
  retryable?: boolean;
  errorSummary?: string;
};

export type ExecutedTerminalTool = {
  directive: TerminalToolCallDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: "bud_runtime_limit" | "service_backfill_limit" | "service_observe_limit" | null;
  result: TerminalCallResult;
  payload: Record<string, unknown>;
};

/** One live terminal as the model sees it in `terminal_open` / `terminal_list` results. */
export type TerminalListEntry = {
  terminal: string;
  session_id: string;
  label: string | null;
  default: boolean;
  /** `lost`: the terminal is open but its shell is gone; a `terminal_send` restarts it. */
  state: string;
  /** With `state: "lost"`: `machine_restarted` or `holder_gone`. */
  lost_reason?: string;
  cwd: string | null;
  /** The machine the terminal runs on. */
  machine_id: string;
  /** That machine's name, when the Bud can use more than one. */
  machine?: string;
};

/** A machine the thread's Bud can use, as the model sees it in `terminal_list`. */
export type TerminalMachineEntry = {
  machine: string;
  os: string;
  status: "online" | "offline";
  default: boolean;
};

export type ExecutedTerminalManageTool = {
  directive: TerminalManageToolCallDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: null;
  result: { kind: "terminals"; ok: boolean; error?: string; sessionId?: string };
  payload: Record<string, unknown>;
};

export function isTerminalManageToolDirective(
  directive: AgentToolCallDirective,
): directive is TerminalManageToolCallDirective {
  return directive.tool === "terminal.open" || directive.tool === "terminal.close" || directive.tool === "terminal.list";
}

export type WebViewCallResult = {
  kind: "web_view";
  action: "open" | "close" | "list";
  proxiedSite?: Record<string, unknown> | null;
  proxiedSites?: Record<string, unknown>[];
  webView?: Record<string, unknown> | null;
  transport?: Record<string, unknown> | null;
  websocketTransport?: Record<string, unknown> | null;
  disabled?: boolean;
  detached?: boolean;
  error?: string;
  errorCode?: AgentToolErrorCode;
  retryable?: boolean;
};

export type ExecutedWebViewTool = {
  directive: WebViewToolCallDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: null;
  result: WebViewCallResult;
  payload: Record<string, unknown>;
};

export type UserQuestionCallResult = {
  kind: "user_questions";
  requestId: string;
  responses: AskUserQuestionsToolResult["responses"];
};

export type ExecutedUserQuestionTool = {
  directive: UserQuestionToolCallDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: null;
  result: UserQuestionCallResult;
  payload: Record<string, unknown>;
};

export type PersonalDataToolCallDirective = Extract<AgentToolCallDirective, { tool: PersonalDataTool }>;
export type ExecutedPersonalDataTool = {
  directive: PersonalDataToolCallDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: null;
  result: { kind: "personal_data"; ok: boolean; error?: string; retryable?: boolean };
  payload: Record<string, unknown>;
};
export type AutomationToolCallDirective = Extract<AgentToolCallDirective, { tool: AutomationToolName }>;
export type ExecutedAutomationTool = {
  directive: AutomationToolCallDirective; args: Record<string, unknown>; summary: string; outputTruncationReason: null;
  result: { kind: "automation"; ok: boolean; error?: string; retryable?: boolean }; payload: Record<string, unknown>;
};
export function isAutomationToolDirective(directive: AgentToolCallDirective): directive is AutomationToolCallDirective {
  return isAutomationToolName(directive.tool);
}
export type WebRetrievalToolCallDirective = Extract<AgentToolCallDirective, { tool: WebTool }>;
export type ExecutedWebRetrievalTool = {
  directive: WebRetrievalToolCallDirective; args: Record<string, unknown>; summary: string; outputTruncationReason: null;
  result: { kind: "web_retrieval"; ok: boolean; error?: string; retryable?: boolean }; payload: Record<string, unknown>;
};
export function isWebRetrievalToolDirective(directive: AgentToolCallDirective): directive is WebRetrievalToolCallDirective {
  return isWebTool(directive.tool);
}
export type ExecutedBrowserTool = {
  directive: Extract<AgentToolCallDirective, { tool: BrowserToolName }>;
  args: Record<string, unknown>; summary: string; outputTruncationReason: null;
  result: { kind: "browser"; ok: boolean; error?: string; retryable?: boolean };
  payload: Record<string, unknown>;
};
export function isBrowserToolDirective(directive: AgentToolCallDirective): directive is ExecutedBrowserTool["directive"] {
  return isBrowserToolName(directive.tool);
}
export type SourceRequestToolCallDirective = Extract<AgentToolCallDirective, { tool: "data_source_request" }>;
/** A request for a data source that was answered at once, with no card. */
export type ExecutedSourceRequestTool = {
  directive: SourceRequestToolCallDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: null;
  result: { kind: "source_access"; ok: boolean; error?: string };
  payload: Record<string, unknown>;
};
export function isSourceRequestToolDirective(directive: AgentToolCallDirective): directive is SourceRequestToolCallDirective {
  return directive.tool === "data_source_request";
}
export type GoogleToolCallDirective = Extract<AgentToolCallDirective, { tool: GoogleToolName }>;
export type ExecutedGoogleTool = {
  directive: GoogleToolCallDirective; args: Record<string, unknown>; summary: string; outputTruncationReason: null;
  result: { kind: "google"; ok: boolean; error?: string; retryable?: boolean }; payload: Record<string, unknown>;
};
export function isGoogleToolDirective(directive: AgentToolCallDirective): directive is GoogleToolCallDirective {
  return directive.tool === "google_search_tools" || directive.tool === "google_call";
}
export type IMessageToolCallDirective = Extract<AgentToolCallDirective, { tool: IMessageToolName }>;
export type ExecutedIMessageTool = {
  directive: IMessageToolCallDirective; args: Record<string, unknown>; summary: string; outputTruncationReason: null;
  result: { kind: "imessage"; ok: boolean; error?: string; retryable: false }; payload: Record<string, unknown>;
};
export function isIMessageToolDirective(directive: AgentToolCallDirective): directive is IMessageToolCallDirective {
  return directive.tool === "imessage_send";
}
export type ExecutedAgentTool =
  | ExecutedIMessageTool
  | ExecutedGoogleTool
  | ExecutedSourceRequestTool
  | ExecutedBrowserTool
  | ExecutedWebRetrievalTool
  | ExecutedAutomationTool
  | ExecutedTerminalTool
  | ExecutedTerminalManageTool
  | ExecutedWebViewTool
  | ExecutedUserQuestionTool
  | ExecutedPersonalDataTool
  | ExecutedThreadTool
  | ExecutedBudTool;

export function isBudToolDirective(directive: AgentToolCallDirective): directive is BudToolDirective {
  return isBudToolName(directive.tool);
}

export function isThreadToolDirective(directive: AgentToolCallDirective): directive is ThreadToolDirective {
  return isThreadToolName(directive.tool);
}

export const AGENT_MESSAGE_DURATION_SOURCE = "service_wall_clock" as const;

export type AgentMessageTiming = {
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
};

export type ToolExecutionTiming = AgentMessageTiming;

export type AgentToolErrorCode =
  | "MACHINE_DISCONNECTED"
  | "TIMEOUT"
  | "EXEC_FAILED"
  | "CANCELED"
  /** The terminal's shell was gone; a new one was started and the input was not sent. */
  | "TERMINAL_RESTARTED"
  /** The terminal's shell is gone and nothing was started. */
  | "TERMINAL_LOST";

export type AgentTransportToolError = {
  error: string;
  code: AgentToolErrorCode;
  retryable: boolean;
  summary: string;
};

export function toolNameForConversation(
  tool: AgentToolCallDirective["tool"],
):
  | "terminal_send"
  | "terminal_observe"
  | "terminal_wait"
  | "terminal_open"
  | "terminal_close"
  | "terminal_list"
  | "web_view_open"
  | "web_view_close"
  | "web_view_list"
  | GoogleToolName
  | IMessageToolName
  | BrowserToolName
  | PersonalDataTool
  | WebTool
  | "data_request_api_key"
  | "data_source_request"
  | ThreadToolName
  | BudToolName
  | AutomationToolName
  | typeof ASK_USER_QUESTIONS_TOOL {
  switch (tool) {
    case "automations_list":
    case "automations_get":
    case "automations_history":
    case "automations_create_draft":
    case "automations_update_draft":
    case "automations_request_activation":
    case "automations_request_existing_contacts":
    case "automations_pause":
    case "data_request_api_key":
    case "data_source_request":
    case "thread_start":
    case "thread_send":
    case "thread_wait":
    case "thread_stop":
    case "bud_list":
    case "bud_read":
    case "bud_apply_patch":
    case "skill_load":
    case "browser_exec":
    case "browser_request_handoff":
    case "google_search_tools":
    case "google_call":
    case "imessage_send":
    case "web_search":
    case "web_read":
    case "contacts_get":
    case "contacts_search":
    case "contacts_history":
    case "location_context":
    case "timeline_query":
    case "health_workouts":
    case "health_sleep":
    case "location_recent":
    case "location_visits":
    case "places_list":
    case "places_create":
    case "places_nearby":
    case "place_details":
      return tool;
    case "terminal.send":
      return "terminal_send";
    case "terminal.observe":
      return "terminal_observe";
    case "terminal.wait":
      return "terminal_wait";
    case "terminal.open":
      return "terminal_open";
    case "terminal.close":
      return "terminal_close";
    case "terminal.list":
      return "terminal_list";
    case "web_view.open":
      return "web_view_open";
    case "web_view.close":
      return "web_view_close";
    case "web_view.list":
      return "web_view_list";
    case ASK_USER_QUESTIONS_TOOL:
      return ASK_USER_QUESTIONS_TOOL;
  }
}

export function isTerminalToolDirective(
  directive: AgentToolCallDirective,
): directive is TerminalToolCallDirective {
  return (
    directive.tool === "terminal.send" ||
    directive.tool === "terminal.observe" ||
    directive.tool === "terminal.wait"
  );
}



export function isUserQuestionToolDirective(
  directive: AgentToolCallDirective,
): directive is UserQuestionToolCallDirective {
  return directive.tool === ASK_USER_QUESTIONS_TOOL;
}

export function isPersonalDataToolDirective(directive: AgentToolCallDirective): directive is PersonalDataToolCallDirective {
  return (PERSONAL_DATA_TOOLS as readonly string[]).includes(directive.tool);
}

export function normalizeToolKeyInput(
  keyValue: unknown,
  keysValue: unknown,
): string | undefined {
  if (typeof keyValue === "string" && keyValue.trim().length > 0) {
    return normalizeTerminalSendKeyName(keyValue);
  }

  if (!Array.isArray(keysValue)) {
    return undefined;
  }

  const keys = keysValue.filter((value): value is string => typeof value === "string");
  if (keys.length !== 1) {
    return undefined;
  }

  const [key] = keys;
  return key.trim().length > 0 ? normalizeTerminalSendKeyName(key) : undefined;
}

export function buildToolArgs(
  directive: AgentToolCallDirective,
): Record<string, unknown> {
  switch (directive.tool) {
    case "automations_list":
    case "automations_get":
    case "automations_history":
    case "automations_create_draft":
    case "automations_update_draft":
    case "automations_request_activation":
    case "automations_request_existing_contacts":
    case "automations_pause":
    case "data_request_api_key":
    case "data_source_request":
    case "thread_start":
    case "thread_send":
    case "thread_wait":
    case "thread_stop":
    case "bud_list":
    case "bud_read":
    case "bud_apply_patch":
    case "skill_load":
    case "browser_exec":
    case "browser_request_handoff":
    case "google_search_tools":
    case "google_call":
    case "imessage_send":
    case "web_search":
    case "web_read":
    case "contacts_get":
    case "contacts_search":
    case "contacts_history":
    case "location_context":
    case "timeline_query":
    case "health_workouts":
    case "health_sleep":
    case "location_recent":
    case "location_visits":
    case "places_list":
    case "places_create":
    case "places_nearby":
    case "place_details":
      return directive.args;
    case "terminal.send":
      return {
        ...(typeof directive.text === "string" ? { text: directive.text } : {}),
        ...(typeof directive.submit === "boolean" ? { submit: directive.submit } : {}),
        ...(directive.key ? { key: directive.key } : {}),
        ...(directive.terminal ? { terminal: directive.terminal } : {}),
      };
    case "terminal.observe":
      return {
        ...(typeof directive.lines === "number" ? { lines: directive.lines } : {}),
        ...(directive.view ? { view: directive.view } : {}),
        ...(directive.terminal ? { terminal: directive.terminal } : {}),
      };
    case "terminal.wait":
      return directive.terminal ? { terminal: directive.terminal } : {};
    case "terminal.open":
      return {
        ...(directive.cwd ? { cwd: directive.cwd } : {}),
        ...(directive.label ? { label: directive.label } : {}),
        ...(directive.machine ? { machine: directive.machine } : {}),
      };
    case "terminal.close":
      return { terminal: directive.terminal };
    case "terminal.list":
      return {};
    case "web_view.open":
      return {
        ...(directive.targetHost ? { target_host: directive.targetHost } : {}),
        target_port: directive.targetPort,
        ...(directive.path ? { path: directive.path } : {}),
        ...(directive.title ? { title: directive.title } : {}),
      };
    case "web_view.close":
      return {
        ...(directive.proxiedSiteId ? { proxied_site_id: directive.proxiedSiteId } : {}),
        ...(directive.disable === true ? { disable: true } : {}),
      };
    case "web_view.list":
      return {};
    case ASK_USER_QUESTIONS_TOOL:
      return directive.request as unknown as Record<string, unknown>;
  }
}

export function serializeTerminalDelta(
  delta?: TerminalDeltaSnapshot | null,
): Record<string, unknown> | null {
  if (!delta) {
    return null;
  }

  return {
    changed: delta.changed,
    text: delta.text,
  };
}

export function buildAgentMessageTiming(
  startedAt: Date,
  finishedAt: Date,
): AgentMessageTiming {
  return {
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
  };
}

export function buildToolExecutionTiming(
  startedAt: Date,
  finishedAt: Date,
): ToolExecutionTiming {
  return buildAgentMessageTiming(startedAt, finishedAt);
}

export function normalizeAgentTransportError(
  error: unknown,
  summaries: Partial<Record<AgentToolErrorCode, string>> = {},
): AgentTransportToolError | null {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.trim().toLowerCase();

  if (!normalized) {
    return null;
  }

  if (normalized === "interrupted" || normalized === "agent_canceled") {
    return {
      error: normalized,
      code: "CANCELED",
      retryable: false,
      summary: summaries.CANCELED ?? "The terminal request was canceled before it completed.",
    };
  }

  if (
    normalized === "machine_offline" ||
    normalized === "machine_disconnected" ||
    normalized.includes("machine_offline") ||
    normalized.includes("bud disconnected") ||
    normalized.includes("machine_disconnected")
  ) {
    return {
      error: "machine_offline",
      code: "MACHINE_DISCONNECTED",
      retryable: true,
      summary: summaries.MACHINE_DISCONNECTED ?? "The machine disconnected before the tool could complete.",
    };
  }

  if (
    normalized === "send_timeout" ||
    normalized === "observe_timeout" ||
    normalized.includes("timeout") ||
    normalized.includes("timed out")
  ) {
    return {
      error: normalized,
      code: "TIMEOUT",
      retryable: true,
      summary: summaries.TIMEOUT ?? "The terminal request timed out before a result was returned.",
    };
  }

  if (
    normalized === "session_not_found" ||
    normalized === "session_closed" ||
    normalized.includes("session_not_found") ||
    normalized.includes("session_closed")
  ) {
    return {
      error: normalized,
      code: "EXEC_FAILED",
      retryable: true,
      summary: summaries.EXEC_FAILED ?? "The terminal session was unavailable before the tool could complete.",
    };
  }

  return null;
}

export function isMachineDisconnectedTransportError(error: unknown): boolean {
  return normalizeAgentTransportError(error)?.code === "MACHINE_DISCONNECTED";
}

export function serializeAgentMessageTiming(
  timing: AgentMessageTiming,
): {
  started_at: string;
  finished_at: string;
  duration_ms: number;
  duration_source: typeof AGENT_MESSAGE_DURATION_SOURCE;
} {
  return {
    started_at: timing.startedAt.toISOString(),
    finished_at: timing.finishedAt.toISOString(),
    duration_ms: timing.durationMs,
    duration_source: AGENT_MESSAGE_DURATION_SOURCE,
  };
}

export function serializeToolExecutionTiming(
  timing: ToolExecutionTiming,
): ReturnType<typeof serializeAgentMessageTiming> {
  return serializeAgentMessageTiming(timing);
}
