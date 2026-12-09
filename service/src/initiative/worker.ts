import { randomUUID } from "node:crypto";
import { GoogleError } from "../google/config.js";
import { collectConversationSourcePage } from "./conversation-source.js";
import { collectGoogleSourcePage } from "./google-source.js";
import { InitiativeRepository } from "./repository.js";

type Repository = Pick<InitiativeRepository, "claimNext" | "getSnapshot" | "assertSourceCurrent" | "persistPage" | "failSource">;
type Collectors = { google: typeof collectGoogleSourcePage; conversation: typeof collectConversationSourcePage };

/** Polling discovers evidence; the existing automation worker owns judgment and delivery admission. */
export class InitiativeSourceWorker {
  private readonly workerId = `initiative-${randomUUID()}`;
  private timer?: NodeJS.Timeout;
  private stopped = true;
  private generation = 0;
  private readonly running = new Set<Promise<boolean>>();
  private readonly controllers = new Set<AbortController>();

  constructor(private readonly repository: Repository = new InitiativeRepository(),
    private readonly report: (code: string) => void = () => {},
    private readonly collectors: Collectors = { google: collectGoogleSourcePage, conversation: collectConversationSourcePage }) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = () => {
      if (this.stopped) return;
      while (this.running.size < 2) {
        const work = this.runOnce().catch(() => { this.report("initiative_worker_failed"); return false; })
          .finally(() => this.running.delete(work));
        this.running.add(work);
      }
    };
    this.timer = setInterval(tick, 2000); this.timer.unref(); tick();
  }

  async stop(): Promise<void> {
    this.stopped = true; this.generation++; clearInterval(this.timer);
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.running]);
  }

  async runOnce(): Promise<boolean> {
    const generation = this.generation;
    const source = await this.repository.claimNext(this.workerId);
    if (!source) return false;
    const controller = new AbortController();
    this.controllers.add(controller);
    if (generation !== this.generation) controller.abort();
    try {
      const checkpoint = async () => { controller.signal.throwIfAborted(); await this.repository.assertSourceCurrent(source); };
      await checkpoint();
      const page = source.kind === "conversation"
        ? await this.collectors.conversation(source, controller.signal)
        : await this.collectors.google({ owner: source.createdByUserId, connectionId: source.connectionId!,
          service: source.kind, calendarId: source.calendarId ?? undefined, grantEpoch: source.grantEpoch,
          cursor: source.cursor, getSnapshot: itemId => this.repository.getSnapshot(source, itemId) },
        { signal: controller.signal, checkpoint });
      controller.signal.throwIfAborted();
      await checkpoint();
      // Continue pagination promptly; this timer never determines whether to text.
      await this.repository.persistPage(source, page, page.ready ? 60_000 : 0);
    } catch (error) {
      const code = controller.signal.aborted ? "initiative_source_stopped"
        : error instanceof GoogleError ? error.code : "initiative_source_failed";
      await this.repository.failSource(source, code, 60_000);
      if (!controller.signal.aborted) this.report(code);
    } finally { this.controllers.delete(controller); }
    return true;
  }
}
