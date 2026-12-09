import type { CanonicalTool } from "../llm/index.js";

/**
 * Tools for handing work to another thread (design D11). A thread started
 * this way is a normal thread: it has an origin and does not show in lists.
 *
 * Optional parameters accept null: a provider with strict schemas (OpenAI)
 * makes every property required, so "not set" has to be a permitted value.
 */
export const THREAD_TOOL_NAMES = ["thread_start", "thread_send", "thread_wait", "thread_stop", "bud_list"] as const;
export type ThreadToolName = (typeof THREAD_TOOL_NAMES)[number];
export const isThreadToolName = (name: string): name is ThreadToolName =>
  (THREAD_TOOL_NAMES as readonly string[]).includes(name);

const optionalString = (description: string, extra: { maxLength?: number } = {}) =>
  ({ type: ["string", "null"] as Array<"string" | "null">, description, ...extra });

export const THREAD_CANONICAL_TOOLS: CanonicalTool[] = [
  {
    name: "thread_start",
    description: "Start a new thread and give it a task. The new thread runs on its own, in parallel with this one, with its own context and its own terminal; "
      + "it cannot see this conversation unless context is \"fork\". Write the task so it stands alone: the goal, what is already known, where things are, and what its final reply should contain. "
      + "Returns the new thread's id and the id of the invocation doing the task. This call does not wait: call thread_wait with that thread id "
      + "to have the result (its final reply) delivered to this thread, or carry on and check later; don't ask it to message you back. Use it for independent work that can run alongside yours; do small or dependent steps yourself. "
      + "To redo or continue work in a thread you already started (including one that was stopped or failed), thread_send to it instead of starting another.",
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
      + "Returns the id of the invocation that will handle it; call thread_wait to have its final reply delivered to this thread, rather than asking it to message you back. "
      + "When another thread gave you work and waits for it, your final reply already reaches it: don't also send the result with thread_send; send only what it needs before you finish.",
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
    description: "Have the results of work on other threads delivered to this thread. Name every thread whose result you need together: "
      + "with until \"all\" (the default) the results arrive as one message when all of them have finished; with \"first\", when the first one has "
      + "(for racing alternatives; the others keep running). Failed, stopped and deleted work counts as finished, with the reason. "
      + "If that is already true, this returns the results at once and you continue. Otherwise it ends your turn after this step: "
      + "say anything the user should read now in the same step. The user can talk to you while you wait; the results still arrive. "
      + "A pending wait lasts across turns, and answering the user in between does not cancel it, so there's no need to call thread_wait "
      + "again for the same threads. "
      + "For each thread, with no invocation named it is the most recent work this thread sent there.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        threads: { type: "array", minItems: 1, maxItems: 8, description: "The threads to wait for.",
          items: { type: "object", additionalProperties: false,
            properties: {
              thread: { type: "string", description: "A thread id, from thread_start, thread_send or bud_list." },
              invocation: optionalString("A specific invocation id on that thread, from thread_start or thread_send."),
            },
            required: ["thread"] } },
        until: { type: ["string", "null"] as Array<"string" | "null">, enum: ["all", "first", null],
          description: "\"all\" (default): deliver when every thread has finished. \"first\": deliver when one has." },
      },
      required: ["threads"],
    },
  },
  {
    name: "thread_stop",
    description: "Stop another thread's work, and the threads it started (unless they were started with stop_with_me false). "
      + "Use it when the user asks to stop that work or it is no longer needed. A thread_wait on it then reports it as stopped.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { thread: { type: "string", description: "The thread id to stop." } },
      required: ["thread"],
    },
  },
  {
    name: "bud_list",
    description: "List this user's Buds: id, name, machines, and recent threads with their ids and titles. Use it to find a Bud or thread to hand work to or message.",
    parameters: { type: "object", additionalProperties: false, properties: {}, required: [] },
  },
];
