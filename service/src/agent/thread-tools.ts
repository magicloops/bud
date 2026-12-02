import type { CanonicalTool } from "../llm/index.js";

/**
 * Tools for handing work to another thread (design D11). A thread started
 * this way is a normal thread: it has an origin and does not show in lists.
 *
 * Optional parameters accept null: a provider with strict schemas (OpenAI)
 * makes every property required, so "not set" has to be a permitted value.
 */
export const THREAD_TOOL_NAMES = ["thread_start", "thread_send", "thread_wait", "bud_list"] as const;
export type ThreadToolName = (typeof THREAD_TOOL_NAMES)[number];
export const isThreadToolName = (name: string): name is ThreadToolName =>
  (THREAD_TOOL_NAMES as readonly string[]).includes(name);

const optionalString = (description: string, extra: { maxLength?: number } = {}) =>
  ({ type: ["string", "null"] as Array<"string" | "null">, description, ...extra });

export const THREAD_CANONICAL_TOOLS: CanonicalTool[] = [
  {
    name: "thread_start",
    description: "Start a new thread and give it a task. The new thread runs on its own, in parallel with this one, with its own context and its own terminal; "
      + "it cannot see this conversation unless context is \"fork\". Write the task so it stands alone: the goal, what is already known, where things are, and what to report back. "
      + "Returns the new thread's id and the id of the invocation doing the task. This call does not wait: use thread_wait with that thread id to get the result, "
      + "or carry on and check later. Use it for independent work that can run alongside yours; do small or dependent steps yourself.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        task: { type: "string", minLength: 1, maxLength: 50_000, description: "The instructions for the new thread." },
        bud: optionalString("Which Bud runs it. Omit (or null) for this Bud. A Bud id from bud_list for another existing Bud: the work then runs with that Bud's machines, not this one's. "
          + "\"clone\" for a new Bud copied from this one. \"new\" for a new, bare Bud."),
        context: { type: ["string", "null"] as Array<"string" | "null">, enum: ["fresh", "fork", null],
          description: "\"fresh\" (default): the new thread knows only the task. \"fork\": it also inherits this conversation up to this call; only for this Bud." },
        machines: { type: ["array", "null"] as Array<"array" | "null">, items: { type: "string" as const }, maxItems: 16,
          description: "Only with bud \"new\": machine ids or names, taken from this Bud's machines, to give the new Bud. Omit for a Bud with no machine." },
        name: optionalString("Only with bud \"new\": a name for the new Bud.", { maxLength: 120 }),
        title: optionalString("A short title for the new thread.", { maxLength: 200 }),
        model: optionalString("A model id for the new thread. Omit to use the Bud's default; a fork always starts on this thread's model."),
        stop_with_me: { type: ["boolean", "null"] as Array<"boolean" | "null">,
          description: "Default true: stopping this thread also stops the new one. False lets it keep running." },
      },
      required: ["task"],
    },
  },
  {
    name: "thread_send",
    description: "Send a message to another thread of this user, as input to its agent. If that thread is in the middle of a turn, the message is read when the turn ends. "
      + "Name a thread, or name only a Bud to start a new thread there with this message. The message is shown in that thread under this Bud's name. "
      + "Returns the id of the invocation that will handle it; use thread_wait to get the reply.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        thread: optionalString("The thread id to message."),
        bud: optionalString("With no thread: a Bud id from bud_list. A new thread is started on that Bud."),
        text: { type: "string", minLength: 1, maxLength: 50_000, description: "The message." },
      },
      required: ["text"],
    },
  },
  {
    name: "thread_wait",
    description: "Wait for work on another thread to finish, then return its outcome: the status and the thread's final message, or why it did not finish. "
      + "With no invocation named, it waits for the most recent work this thread sent to that thread. Returns at once if that work has already finished. "
      + "This pauses the turn without using anything while it waits. Waiting on a thread that is waiting on this one is refused.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        thread: { type: "string", description: "The thread id to wait on." },
        invocation: optionalString("A specific invocation id on that thread, from thread_start or thread_send."),
      },
      required: ["thread"],
    },
  },
  {
    name: "bud_list",
    description: "List this user's Buds: id, name, machines, and recent threads with their ids and titles. Use it to find a Bud or thread to hand work to or message.",
    parameters: { type: "object", additionalProperties: false, properties: {}, required: [] },
  },
];
