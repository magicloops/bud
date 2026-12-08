import 'dotenv/config';
import { constants, open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { db, pool } from '../db/client.js';
import { userFileTable } from './schema.js';
import { assertFileId } from './contracts.js';
import { digest, s3Files } from './objects.js';
import { fileDescriptor, verified } from './transport.js';

// Run with the old service stopped. Default is a local checksum audit.
// --apply explicitly copies to the configured S3 bucket and clears the legacy DB cache.
const [directory, flag] = process.argv.slice(2);
if (!directory || !isAbsolute(directory) || (flag && flag !== '--apply'))
  throw Error('usage: uploads:migrate-disk /absolute/old/uploads [--apply]');
const objects = flag ? s3Files() : undefined;
let cursor = '',
  count = 0;
try {
  for (;;) {
    const rows = await db
      .select()
      .from(userFileTable)
      .where(
        and(eq(userFileTable.state, 'ready'), isNull(userFileTable.deletedAt), gt(userFileTable.id, cursor)),
      )
      .orderBy(asc(userFileTable.id))
      .limit(10);
    if (!rows.length) break;
    for (const row of rows) {
      assertFileId(row.id);
      const file = verified.parse(fileDescriptor(row));
      const source = await open(
        join(directory, file.id),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let bytes: Buffer;
      try {
        const stat = await source.stat();
        if (!stat.isFile() || stat.size !== file.size) throw Error('source size mismatch');
        bytes = await source.readFile();
      } finally {
        await source.close();
      }
      if (digest(bytes) !== file.sha256) throw Error('source checksum mismatch');
      if (objects) {
        try {
          await objects.put(file, bytes);
        } catch (error) {
          if (!(error instanceof Error && error.name === 'PreconditionFailed')) throw error;
        }
        await objects.original(file); // verifies size and SHA on a new or previously copied object
        if (row.document) {
          await objects.cache(file, row.document);
          if (!isDeepStrictEqual(await objects.cached(file), row.document))
            throw Error('extraction cache verification failed');
          await db
            .update(userFileTable)
            .set({ document: null })
            .where(
              and(
                eq(userFileTable.id, file.id),
                eq(userFileTable.createdByUserId, file.owner),
                eq(userFileTable.sha256, file.sha256),
              ),
            );
        }
      }
      count++;
      cursor = file.id;
    }
  }
  console.log(`${objects ? 'Migrated' : 'Verified locally'} ${count} ready files.`);
} finally {
  await pool.end();
}
