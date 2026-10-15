import { and, eq, inArray, isNull, sql, desc, lt } from 'drizzle-orm';
import { ulid } from 'ulid';
import { rpc, uploadOrigin } from './transport.js';
import { db, type Database } from '../db/client.js';
import { userFileTable, type UserFile } from './schema.js';
import { attachmentIds, assertFileId, FileError, MAX_MESSAGE_BYTES, MAX_USER_BYTES, type FileIntent } from './contracts.js';

export const attachment = (file: UserFile) => ({ file_id: file.id, name: file.name,
  mime_type: file.mimeType, size_bytes: file.sizeBytes });

export class FileRepository {
  constructor(private readonly database: Database = db) {}
  async search(owner: string, input: { query: string; cursor?: string; limit: number }) {
    const ownedReady = and(eq(userFileTable.createdByUserId, owner), isNull(userFileTable.deletedAt),
      eq(userFileTable.state, 'ready'));
    const columns = {file_id: userFileTable.id, name: userFileTable.name,
      mime_type: userFileTable.mimeType, size_bytes: userFileTable.sizeBytes};
    // Bound one search page to 16 cache reads. The next cursor resumes after
    // the last examined row, including pages with no matches.
    const scanLimit = input.query ? 16 : input.limit;
    const rows = await this.database.select({...columns, sha256: userFileTable.sha256}).from(userFileTable)
      .where(and(ownedReady, input.cursor ? lt(userFileTable.id, input.cursor) : undefined))
      .orderBy(desc(userFileTable.id)).limit(scanLimit + 1);
    const page = rows.slice(0, scanLimit);
    const query = input.query.toLowerCase();
    const matches = new Set(page.filter(row => row.name.toLowerCase().includes(query)).map(row => row.file_id));
    const candidates = page.flatMap(row => row.sha256 && !matches.has(row.file_id)
      ? [{id: row.file_id, sha256: row.sha256}] : []);
    if (candidates.length) {
      const {ids} = await rpc<{ids: string[]}>(uploadOrigin(), '/internal/search', {owner, files: candidates, query: input.query});
      ids.forEach(id => matches.add(id));
    }
    const found = page.filter(row => matches.has(row.file_id));
    const selected = found.slice(0, input.limit);
    const next = found.length > input.limit ? selected.at(-1) : rows.length > scanLimit ? page.at(-1) : null;
    // Recheck revocations after search crosses the AWS service boundary.
    const files = selected.length ? await this.database.select(columns).from(userFileTable)
      .where(and(ownedReady, inArray(userFileTable.id, selected.map(row => row.file_id))))
      .orderBy(desc(userFileTable.id)) : [];
    return {files, next_cursor: next?.file_id ?? null};
  }
  async reserve(owner: string, intent: FileIntent) {
    return this.database.transaction(async tx => {
      // Serialize reservations per owner, including parallel requests/instances.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`files:${owner}`}, 0))`);
      const [usage] = await tx.select({ count: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${userFileTable.sizeBytes}),0)::float8` })
        .from(userFileTable).where(and(eq(userFileTable.createdByUserId, owner), isNull(userFileTable.deletedAt),
          sql`(${userFileTable.state} = 'ready' or (${userFileTable.state} in ('pending','uploading') and ${userFileTable.createdAt} > now() - interval '1 hour'))`));
      if (usage.count >= 1000) throw new FileError('file_count_quota_exceeded', 413);
      if (Number(usage.bytes) + intent.size_bytes > MAX_USER_BYTES) throw new FileError('file_quota_exceeded', 413);
      const [row] = await tx.insert(userFileTable).values({ id: `file_${ulid()}`, createdByUserId: owner,
        name: intent.name, mimeType: intent.mime_type, sizeBytes: intent.size_bytes }).returning();
      return row;
    });
  }
  async owned(owner: string, id: string, ready = true) {
    assertFileId(id);
    const [row] = await this.database.select().from(userFileTable).where(and(eq(userFileTable.id, id),
      eq(userFileTable.createdByUserId, owner), isNull(userFileTable.deletedAt),
      ...(ready ? [eq(userFileTable.state, 'ready')] : []))).limit(1);
    if (!row) throw new FileError('file_not_found', 404);
    return row;
  }
  async begin(owner: string, id: string) {
    await this.owned(owner, id, false);
    const [row] = await this.database.update(userFileTable).set({ state: 'uploading', updatedAt: new Date() })
      .where(and(eq(userFileTable.id, id), eq(userFileTable.createdByUserId, owner), isNull(userFileTable.deletedAt),
        eq(userFileTable.state, 'pending'), sql`${userFileTable.createdAt} > now() - interval '1 hour'`)).returning();
    if (!row) throw new FileError('upload_already_started_or_expired', 409);
    return row;
  }
  async finish(owner: string, id: string, sha256: string) {
    const [row] = await this.database.update(userFileTable).set({ state: 'ready', sha256, updatedAt: new Date() })
      .where(and(eq(userFileTable.id, id), eq(userFileTable.createdByUserId, owner), isNull(userFileTable.deletedAt),
        eq(userFileTable.state, 'uploading'))).returning();
    if (!row) throw new FileError('file_not_found', 404);
    return row;
  }
  async fail(owner: string, id: string) {
    await this.database.update(userFileTable).set({ state: 'failed', updatedAt: new Date() }).where(and(
      eq(userFileTable.id, id), eq(userFileTable.createdByUserId, owner), eq(userFileTable.state, 'uploading')));
  }
  async attachments(owner: string, input: unknown) {
    const parsed = attachmentIds.safeParse(input ?? []);
    if (!parsed.success) throw new FileError('invalid_attachments');
    const files = await Promise.all(parsed.data.map(id => this.owned(owner, id)));
    if (files.reduce((sum, file) => sum + file.sizeBytes, 0) > MAX_MESSAGE_BYTES) throw new FileError('attachments_too_large', 413);
    return files.map(attachment);
  }
  async remove(owner: string, id: string) {
    await this.owned(owner, id, false);
    await this.database.update(userFileTable).set({ deletedAt: new Date(), document: null, updatedAt: new Date() })
      .where(and(eq(userFileTable.id, id), eq(userFileTable.createdByUserId, owner)));
  }
  async cleanupCandidates() {
    // Fence expired writers before touching their objects. A ready transition
    // and expiry compete on the same row, so cleanup cannot delete a ready file.
    await this.database.update(userFileTable).set({state:'failed', updatedAt:new Date()})
      .where(and(inArray(userFileTable.state, ['pending','uploading']),
        sql`${userFileTable.createdAt} < now() - interval '1 hour'`));
    // Retain tombstones past the upload deadline so a PUT racing with a delete
    // is removed on a later sweep even when the immediate delete won the race.
    return this.database.select({id:userFileTable.id, owner:userFileTable.createdByUserId}).from(userFileTable)
      .where(and(sql`(${userFileTable.deletedAt} is not null or ${userFileTable.state} = 'failed')`,
        sql`${userFileTable.updatedAt} < now() - interval '15 minutes'`)).limit(100);
  }
  async forget(ids: string[]) {
    if (ids.length) await this.database.delete(userFileTable).where(and(inArray(userFileTable.id, ids), sql`
      ${userFileTable.deletedAt} is not null or ${userFileTable.state} = 'failed' or
      (${userFileTable.state} in ('pending','uploading') and ${userFileTable.createdAt} < now() - interval '1 hour')`));
  }
}
export const files = new FileRepository();
