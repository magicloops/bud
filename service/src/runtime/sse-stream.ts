import type { FastifyReply } from "fastify";

/**
 * End an SSE response after the events already queued with `reply.sse()`.
 *
 * `fastify-sse-v2` queues each event and pipes the queue into the response
 * asynchronously, so calling `reply.raw.end()` right after `reply.sse()` makes
 * the pipe write the queued event after the end. Node reports that as an
 * `'error'` on the response (`ERR_STREAM_WRITE_AFTER_END`). Ending the queue
 * instead lets the pipe flush it and end the response itself.
 */
export function endSseStream(reply: FastifyReply): void {
  const source = (reply as Partial<Pick<FastifyReply, "sseContext">>).sseContext?.source;
  if (source) {
    source.end();
    return;
  }
  if (!reply.raw.writableEnded) reply.raw.end();
}
