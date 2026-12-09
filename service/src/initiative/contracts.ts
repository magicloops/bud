import type { AutomationDefinition } from "../personal-data/automation-contracts.js";

export type NotificationDefinition = Extract<AutomationDefinition, { event_type: "initiative" | "schedule" }>;
export type InitiativeKind = "gmail" | "calendar" | "conversation";
export type InitiativeObservation = {
  itemId: string; revision: string; resource: Record<string, unknown>;
  previous?: Record<string, unknown> | null;
  change: "received" | "created" | "updated" | "cancelled";
  observedAt: Date; baseline: boolean;
};
export type InitiativePage = {
  cursor: Record<string, unknown>; grantEpoch: number | null; accountEmail?: string | null;
  reset?: boolean; ready: boolean; observations: InitiativeObservation[];
};
export type InitiativeSourceLease = {
  id: string; automationId: string; revision: number; kind: InitiativeKind;
  connectionId: string | null; calendarId: string | null; grantEpoch: number | null;
  accountEmail: string | null; cursor: Record<string, unknown> | null;
  createdByUserId: string; tenantId: string | null; leaseOwner: string; leaseFence: number; generation: number;
};
export type NotificationExecution = {
  automationId: string; revision: number; deliveryId: string; invocationId: string;
  invocationFence: number; workerId: string | null; initiativeAttempt: number;
  owner: string; executionThreadId: string; definition: NotificationDefinition;
  notification: { channel: "imessage"; connection_id: string; thread_id: string };
  item: null | {
    id: string; kind: InitiativeKind; evidence: Record<string, unknown>; previous: Record<string, unknown> | null;
    change: "received" | "created" | "updated" | "cancelled"; observedAt: Date;
    connectionId: string | null; calendarId: string | null; grantEpoch: number | null; accountEmail: string | null;
  };
};
export type InitiativeDecision = {
  decision: "send" | "skip" | "defer"; reason: string; text?: string; deferUntil?: Date;
};
