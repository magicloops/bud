import { GOOGLE_AGENT_TOOLS } from "../google/agent-tools.js";
import { BROWSER_REPL_TOOLS, BROWSER_TOOL_NAMES } from "./browser-tools.js";
import { WEB_CANONICAL_TOOLS } from "./web-retrieval-tools.js";
import { retrievalAvailable } from "../web-retrieval/config.js";
import { AUTOMATION_CANONICAL_TOOLS, EXISTING_CONTACTS_REVIEW_TOOL } from "./automation-tools.js";
import type { CanonicalTool } from "../llm/index.js";
import type { AgentEnvironmentSnapshot } from "./environment.js";
import { estimateCanonicalToolsTokens } from "./context-budget.js";
import { ASK_USER_QUESTIONS_TOOL } from "./user-question-contracts.js";
import { PERSONAL_DATA_CANONICAL_TOOLS } from "./personal-data-tools.js";
import { APP_PERMISSION_TOOL } from "./app-permission-tool.js";
import { SOURCE_REQUEST_CANONICAL_TOOL } from "./source-request-tool.js";
import { THREAD_CANONICAL_TOOLS } from "./thread-tools.js";
import { BUD_APPLY_PATCH_CANONICAL_TOOL, BUD_READ_CANONICAL_TOOL, SKILL_LOAD_CANONICAL_TOOL } from "./bud-tools.js";

// Canonical tool definitions using standard JSON Schema.
export const AGENT_CANONICAL_TOOLS: CanonicalTool[] = [
  ...PERSONAL_DATA_CANONICAL_TOOLS,
  {
    name: "terminal_send",
    description:
      "Send input to the thread terminal — the one way to run shell commands and to drive interactive programs. Provide exactly one of text or key. At a shell prompt, text runs as a command and the result carries the real exit_code, duration_ms, and output. Inside a running program (TUI, REPL, prompt, pager), text is typed to it and the result carries the screen delta. While a program is running, text goes to the program, not the shell — to interrupt or exit it, send key \"ctrl+c\" or the program's own quit command as text; never type shell commands until it has exited. The daemon waits for the program to be ready before typing and decides how long to wait; you configure nothing.",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "Text to type: a shell command (multi-line heredocs/scripts allowed) or input for the foreground program. Presses Enter afterward by default; set submit to false to type without submitting (e.g. composing text in an editor buffer).",
        },
        submit: {
          type: "boolean",
          description:
            "Whether to press Enter after text (default true). Ignored for key gestures.",
        },
        key: {
          type: "string",
          description:
            'One semantic key gesture. Use backend-neutral names such as "ctrl+c", "enter", "escape", "up", or "q".',
        },
        terminal: {
          type: "string",
          description:
            'Handle of the terminal to use, such as "t2". Omit it to use the thread\'s default terminal, which is what you want unless you opened another with terminal_open.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "terminal_observe",
    description:
      "Look at the terminal without sending input: what changed since the last observation (delta), the full rendered screen, or recent scrollback history.",
    parameters: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: ["delta", "screen", "history"],
          description:
            "Observation view. Defaults to delta. Use screen for the full current screen and history for recent scrollback.",
        },
        lines: {
          type: "integer",
          description:
            "Optional number of scrollback lines to include. Negative values mean recent history.",
        },
        terminal: {
          type: "string",
          description:
            'Handle of the terminal to use, such as "t2". Omit it to use the thread\'s default terminal, which is what you want unless you opened another with terminal_open.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "terminal_wait",
    description:
      "Wait until the terminal needs your attention, then return what changed. There is nothing to configure: " +
      "it returns when the running command finishes (with its exit code), when the shell prompt returns, or when " +
      "output painted during the wait stops changing (a TUI asking a question, a finished step) — and immediately " +
      "if the terminal is already idle. Use this instead of repeatedly observing while anything is working. " +
      "The service owns the wait budget; if nothing has happened when it expires, the result says so and you can call it again.",
    parameters: {
      type: "object",
      properties: {
        terminal: {
          type: "string",
          description:
            'Handle of the terminal to use, such as "t2". Omit it to use the thread\'s default terminal, which is what you want unless you opened another with terminal_open.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "terminal_open",
    description:
      "Open another terminal in this thread and get its handle (t2, t3, …). Each terminal is a separate shell with its own working directory, running program and screen. " +
      "Open one when something must keep running while you work elsewhere (a dev server, a watcher, a long build, a REPL) or when you need a second directory at the same time. " +
      "For ordinary sequential commands keep using the default terminal: you do not need to open anything first. Pass the returned handle as `terminal` to terminal_send, terminal_observe and terminal_wait.",
    parameters: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute directory to start the shell in. Defaults to the machine's default directory.",
        },
        label: {
          type: "string",
          description: 'Short name shown to the user on the terminal tab, such as "dev server".',
        },
        machine: {
          type: "string",
          description: "Name of the machine to open the terminal on, when this Bud can use more than one. Omit it to use the Bud's default machine. terminal_list shows the machines.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "terminal_close",
    description:
      "Close a terminal by handle. Its shell and anything still running in it are terminated, and the handle is never reused. Close terminals you opened once their work is done.",
    parameters: {
      type: "object",
      properties: {
        terminal: {
          type: "string",
          description: 'Handle of the terminal to close, such as "t2".',
        },
      },
      required: ["terminal"],
      additionalProperties: false,
    },
  },
  {
    name: "terminal_list",
    description:
      "List this thread's open terminals: handle, label, which one is the default, state and working directory.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "web_view_open",
    description:
      "Attach a running local HTTP server to this thread. Before launching a new project, check its port with web_view_list. After a successful open, test local_url and give the user a Markdown link to web_view.view_url.",
    parameters: {
      type: "object",
      properties: {
        target_port: {
          type: "integer",
          minimum: 1,
          maximum: 65535,
          description: "Loopback port where the local web server is listening.",
        },
        target_host: {
          type: "string",
          enum: ["127.0.0.1", "localhost", "::1"],
          description:
            "Loopback host. A port alone reuses its only active web view. Defaults to localhost for new views. If the user names localhost, 127.0.0.1, or ::1 explicitly, preserve that exact host.",
        },
        allow_distinct_host: {
          type: "boolean",
          description: "After a proxied_site_overlap, set true only if the user chooses a separate view for the requested host.",
        },
        path: {
          type: "string",
          description: "Absolute path to open on the local app. Defaults to /.",
        },
        title: {
          type: "string",
          description: "Short display name for the proxied site.",
        },
      },
      required: ["target_port"],
      additionalProperties: false,
    },
  },
  {
    name: "web_view_close",
    description:
      "Detach the current thread web view. Optionally disable the proxied site when the user asked to stop exposing it.",
    parameters: {
      type: "object",
      properties: {
        proxied_site_id: {
          type: "string",
          description: "Optional proxied site id to close. Defaults to the current thread web view.",
        },
        disable: {
          type: "boolean",
          description: "When true, disable the proxied site in addition to detaching it.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "web_view_list",
    description:
      "List up to 50 saved web views on the thread's default machine. Before starting an unrelated project, check its proposed target_port. Any matching view may carry old traffic, even when the server is stopped. The current thread attachment is returned separately.",
    parameters: {
      type: "object",
      properties: {
        target_port: {
          type: "integer",
          minimum: 1,
          maximum: 65535,
          description: "Filter saved views by port across all loopback hosts and states. This does not test or reserve the socket.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: ASK_USER_QUESTIONS_TOOL,
    description:
      "Ask the user one or more structured, skippable questions before continuing the current task. Use only when the answer is needed to proceed. "
      + "To save a place from an address, a business or a description, or to move or resize a saved place, ask a place question: the user "
      + "places the pin on a map, starting from your query, and the answer is the saved place (its id, coordinate and radius). Never guess or "
      + "look up coordinates for a place; ask several places in one call.",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short title for the question prompt.",
        },
        body: {
          type: "string",
          description: "Optional context explaining why this input is needed.",
        },
        submit_label: {
          type: "string",
          description: "Optional label for the form submit action.",
        },
        skip_all_label: {
          type: "string",
          description: "Optional label for skipping every question.",
        },
        questions: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              question_id: {
                type: "string",
                description: "Stable snake_case or kebab-case id for the question.",
              },
              kind: {
                type: "string",
                enum: ["boolean", "single_choice", "multi_choice", "text", "number", "place"],
              },
              label: {
                type: "string",
                description: "User-visible question text.",
              },
              help_text: {
                type: "string",
                description: "Optional helper text for the question.",
              },
              importance: {
                type: "string",
                enum: ["required", "important", "optional"],
                description: "Advisory importance only; users may still skip.",
              },
              choices: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    choice_id: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  required: ["choice_id", "label"],
                  additionalProperties: false,
                },
              },
              place: {
                type: "object",
                description: "Required for place questions: the place the user will pin on a map and save.",
                properties: {
                  name: { type: "string", description: "The place's name, e.g. Home or Office." },
                  query: { type: "string", description: "Address or search text the map starts from, e.g. 3327 26th St, San Francisco." },
                  place_id: { type: "string", description: "A saved place to move or resize instead of creating one (from places_list)." },
                  radius_m: { type: "number", minimum: 50, maximum: 2000, description: "Suggested radius; the user sets the final one. Defaults to 100 for a new place." },
                },
                required: ["name"],
                additionalProperties: false,
              },
              default_answer: {
                type: "object",
                description: "Optional typed default answer matching the question kind (not for place questions).",
              },
              multiline: { type: "boolean" },
              placeholder: { type: "string" },
              min_length: { type: "integer", minimum: 0 },
              max_length: { type: "integer", minimum: 1 },
              min: { type: "number" },
              max: { type: "number" },
              step: { type: "number", minimum: 0 },
              unit: { type: "string" },
            },
            required: ["kind", "label"],
            additionalProperties: false,
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
  },
];

// Tools that need a machine, by what they need of it.
const TERMINAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "terminal_send",
  "terminal_observe",
  "terminal_wait",
  "terminal_open",
  "terminal_close",
  "terminal_list",
]);
// These run on the Bud's default machine.
const DEFAULT_MACHINE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...BROWSER_TOOL_NAMES,
  "web_view_open",
  "web_view_close",
  "web_view_list",
]);

export function resolveAgentToolsForEnvironment(
  environment: AgentEnvironmentSnapshot,
  options: { google?: boolean; browser?: boolean; browserHandoff?: boolean; webRetrieval?: boolean; appPermissions?: boolean; sourceRequests?: boolean; automations?: boolean; existingContactReviews?: boolean; threads?: boolean; budContent?: boolean; budContentEdit?: boolean } = {},
): CanonicalTool[] {
  const tools = [...AGENT_CANONICAL_TOOLS,
    ...(options.google ? GOOGLE_AGENT_TOOLS : []),
    ...(options.browser ? BROWSER_REPL_TOOLS.filter(tool => options.browserHandoff || tool.name !== "browser_request_handoff") : []),
    ...((options.webRetrieval ?? retrievalAvailable()) ? WEB_CANONICAL_TOOLS : []),
    ...(options.appPermissions ? [APP_PERMISSION_TOOL] : []),
    ...(options.sourceRequests ? [SOURCE_REQUEST_CANONICAL_TOOL] : []),
    ...(options.automations ? AUTOMATION_CANONICAL_TOOLS : []),
    ...(options.automations && options.existingContactReviews ? [EXISTING_CONTACTS_REVIEW_TOOL] : []),
    // Last, so adding them leaves the position of every other tool unchanged.
    ...(options.threads ? THREAD_CANONICAL_TOOLS : []),
    // After those, for the same reason. The Bud's own files need no machine.
    ...(options.budContent ? [BUD_READ_CANONICAL_TOOL] : []),
    ...(options.budContent && options.budContentEdit ? [BUD_APPLY_PATCH_CANONICAL_TOOL] : []),
    ...(options.budContent ? [SKILL_LOAD_CANONICAL_TOOL] : [])];
  // Terminal tools are offered while any granted machine is online; tools tied
  // to the default machine follow it.
  return tools.filter((tool) => {
    if (TERMINAL_TOOL_NAMES.has(tool.name)) return environment.tools.terminal === "available";
    if (DEFAULT_MACHINE_TOOL_NAMES.has(tool.name)) return environment.tools.web_view === "available";
    return true;
  });
}

export const AGENT_TOOL_SCHEMA_TOKENS = estimateCanonicalToolsTokens(AGENT_CANONICAL_TOOLS);
