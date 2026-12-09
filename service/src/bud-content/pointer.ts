import { and, eq, isNull, sql } from "drizzle-orm";
import { db, type Database } from "../db/client.js";
import { budTable, type BudId } from "../db/schema.js";
import type { BudContentPointer, Revision } from "./repository.js";

/** `bud.content_commit`: the one record of which commit is a Bud's current content. */
export class DatabaseBudContentPointer implements BudContentPointer {
  constructor(private readonly database: Pick<Database, "select" | "update"> = db) {}

  async get(budId: BudId): Promise<Revision | null> {
    const [row] = await this.database.select({ commit: budTable.contentCommit }).from(budTable)
      .where(eq(budTable.budId, budId)).limit(1);
    return row?.commit ?? null;
  }

  /** Moves the pointer only if it still equals `expected`. A deleted Bud's content does not change. */
  async advance(budId: BudId, expected: Revision | null, next: Revision): Promise<boolean> {
    const rows = await this.database.update(budTable).set({ contentCommit: next })
      .where(and(
        eq(budTable.budId, budId),
        isNull(budTable.deletedAt),
        sql`${budTable.contentCommit} is not distinct from ${expected}`,
      ))
      .returning({ budId: budTable.budId });
    return rows.length === 1;
  }
}
