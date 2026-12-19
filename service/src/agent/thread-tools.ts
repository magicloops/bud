// Historical transcript names only.
export const THREAD_TOOL_NAMES = ["thread_start", "thread_send", "thread_wait", "thread_stop", "bud_list"] as const;
export type ThreadToolName = (typeof THREAD_TOOL_NAMES)[number];
