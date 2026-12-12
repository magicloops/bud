import { mock } from "node:test";
import {
  DaemonStateStore,
  isAllowedOperationTransition,
  isAllowedStreamTransition,
} from "../runtime/daemon-state.js";

/**
 * The operation and stream rows, held in memory with the store's own rules: a
 * transition the store would refuse is refused here and recorded, where a plain
 * stub would hide it.
 */
export type DurableStateFake = {
  /** Operation id to state. */
  operations: Map<string, string>;
  /** Stream id to state. */
  streams: Map<string, string>;
  /** Transitions asked for that the store refuses, as `from->to`. */
  refused: string[];
  /** Everything written to the operation and audit tables, as given to the store. */
  records: unknown[];
};

export function mockDurableState(): DurableStateFake {
  const operations = new Map<string, string>();
  const streams = new Map<string, string>();
  const refused: string[] = [];
  const records: unknown[] = [];
  const move = (rows: Map<string, string>, allowed: (from: never, to: never) => boolean, id: string, from: readonly string[], to: string) => {
    const invalid = from.find((state) => !allowed(state as never, to as never));
    if (invalid) {
      refused.push(`${invalid}->${to}`);
      throw new Error(`invalid_transition:${invalid}->${to}`);
    }
    const state = rows.get(id);
    if (state && from.includes(state)) rows.set(id, to);
    return null;
  };
  mock.method(DaemonStateStore.prototype, "createOperation", async (args: { operationId: string; state?: string }) => {
    records.push(args);
    operations.set(args.operationId, args.state ?? "offered");
    return {};
  });
  mock.method(DaemonStateStore.prototype, "createStream", async (args: { streamId: string; state?: string }) => {
    streams.set(args.streamId, args.state ?? "opening");
    return {};
  });
  mock.method(DaemonStateStore.prototype, "transitionOperation", async (args: { operationId: string; from: readonly string[]; to: string }) =>
    move(operations, isAllowedOperationTransition, args.operationId, args.from, args.to));
  mock.method(DaemonStateStore.prototype, "transitionStream", async (args: { streamId: string; from: readonly string[]; to: string }) =>
    move(streams, isAllowedStreamTransition, args.streamId, args.from, args.to));
  mock.method(DaemonStateStore.prototype, "appendAuditEvent", async (event: unknown) => {
    records.push(event);
  });
  return { operations, streams, refused, records };
}
