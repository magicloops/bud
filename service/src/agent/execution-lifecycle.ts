import type { AgentToolCallDirective, ExecutedAgentTool } from "./contracts.js";
import type { InvocationRepository } from "./invocation-repository.js";

export type AgentTurnOutcome = {
  status: "succeeded" | "failed" | "canceled" | "waiting_for_user";
  reason?: string;
};

// Internal worker hooks. None of these callbacks or identities come from model
// arguments or browser request bodies. Rejection must prevent the next dispatch.
export interface AgentExecutionHooks {
  /** Only the invocation executor grants GOOGLE access to human-origin turns. */
  googleEnabled?: boolean;
  invocation?: { id: string; fence: number; workerId: string };
  /** Whether this turn may change its Bud's own files. False for an automation run. */
  budContentEdit?: boolean;
  checkpoint(): Promise<void>;
  beforeTool(directive: AgentToolCallDirective): Promise<void>;
  parkTerminalCliWait?(boundary: { callId: string; tool: string; clientId: string }): ReturnType<InvocationRepository["parkTerminalCliWait"]>;
  parkUserBrowserHandoff?(nextCall?:AgentToolCallDirective): ReturnType<InvocationRepository["parkUserBrowserHandoff"]>;
  parkQuestion?(directive: AgentToolCallDirective, questionRequestId: string): Promise<void>;
  /** A delegated wait on other threads. Never parks; the turn ends after the step that registered one. */
  registerThreadWait?(callId: string, clientId: string, input: Parameters<InvocationRepository["registerThreadWait"]>[3]): ReturnType<InvocationRepository["registerThreadWait"]>;
  afterTool(directive: AgentToolCallDirective, execution: ExecutedAgentTool, messageId: string): Promise<void>;
}
