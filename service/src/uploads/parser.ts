import { fork } from 'node:child_process';
import { FileError } from './contracts.js';
import type { UserFile } from './schema.js';

type Document = NonNullable<UserFile['document']>;
type PageImage = { image: string; page_count: number };
let parsing = 0;
export async function parseDocument(
  bytes: Buffer,
  name: string,
  mime: string,
  page?: number,
): Promise<Document | PageImage> {
  if (parsing >= 2) throw new FileError('file_reader_busy', 429);
  parsing++;
  try {
    return await new Promise((resolve, reject) => {
      const child = fork(new URL('./document-worker.mjs', import.meta.url), [], {
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: ['--max-old-space-size=192'],
        env: { PATH: process.env.PATH },
      });
      let result: Document | PageImage | undefined;
      let failure: Error | undefined;
      const timer = setTimeout(() => {
        failure = new FileError('file_read_timeout');
        child.kill('SIGKILL');
      }, 20_000);
      child.on('error', (error) => {
        failure = error;
      });
      child.once('message', (value: Document | PageImage | { error: string }) => {
        if ('error' in value) failure = new FileError(value.error);
        else result = value;
        child.kill('SIGKILL');
      });
      child.once('close', () => {
        clearTimeout(timer);
        if (failure || !result) reject(failure ?? new FileError('file_unreadable'));
        else resolve(result);
      });
      child.send({ bytes, name, mime, page });
    });
  } finally {
    parsing--;
  }
}
