import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import git from "isomorphic-git";
import { createTwoFilesPatch } from "diff";
import type { BlobStore } from "../blob/index.js";
import type { BudId } from "../db/schema.js";
import {
  authorFor,
  COMMITTER,
  formatCommitMessage,
  parseCommitMessage,
  type Attribution,
  type ParsedAttribution,
} from "./attribution.js";

/** A git commit id. A Bud with no commit yet has no repository, which reads as empty content. */
export type Revision = string;
export type FileMode = "100644" | "100755";
export type FileEntry = { path: string; mode: FileMode; size: number };
/** `content: null` deletes the file. `mode` defaults to the file's current mode, or `100644`. */
export type Change = { path: string; content: string | null; mode?: FileMode };

type CommitInput = {
  expectedParent: Revision | null;
  changes: Change[];
  summary: string;
  attribution: Attribution;
};

export type CommitInfo = {
  commit: Revision;
  parent: Revision | null;
  summary: string;
  attribution: ParsedAttribution;
  /** The commit whose content this one restored, if it is a restore. */
  restores: Revision | null;
  committedAt: Date;
  changedPaths: string[];
};

export type FileDiff = {
  path: string;
  status: "added" | "modified" | "deleted";
  /** Unified diff of the file against the commit's parent. */
  patch: string;
};

export type BudContentErrorCode =
  /** The Bud's head is no longer the commit the change was made against. */
  | "stale_parent"
  /** The change would leave the content exactly as it is. */
  | "no_change"
  | "invalid_path"
  /** A commit that is not in this Bud's history. */
  | "unknown_revision"
  /** The pointer names a commit whose pack is missing from the blob store. */
  | "content_missing";

export class BudContentError extends Error {
  constructor(readonly code: BudContentErrorCode, message: string, readonly head: Revision | null = null) {
    super(message);
    this.name = "BudContentError";
  }
}

/**
 * Which commit is a Bud's current one. The database row is the only authority:
 * `advance` moves it only if it still equals `expected`, which is what settles
 * two changes made at the same moment.
 */
export interface BudContentPointer {
  get(budId: BudId): Promise<Revision | null>;
  advance(budId: BudId, expected: Revision | null, next: Revision): Promise<boolean>;
}

/** Keyed by commit alone: a clone shares its source's pack until one of them changes. */
export const packKey = (commit: Revision): string => `bud-content/packs/${commit}.pack`;

const OID = /^[0-9a-f]{40}$/;
const PATH_SEGMENT = /^[^/\0]+$/;
export const MAX_PATH_LENGTH = 200;

/**
 * Structural rules every path must meet. What a Bud's repository may contain
 * (which top-level names, sizes, counts) is decided where changes are accepted.
 */
export function assertContentPath(filePath: string): void {
  const segments = filePath.split("/");
  const bad = filePath.length === 0 || filePath.length > MAX_PATH_LENGTH || filePath !== filePath.trim()
    || segments.some(segment => !PATH_SEGMENT.test(segment) || segment.startsWith(".") || segment !== segment.trim())
    || /[\\\r\n]/.test(filePath);
  if (bad) throw new BudContentError("invalid_path", `Invalid path: ${JSON.stringify(filePath)}`);
}

type TreeFile = { mode: FileMode; oid: string };
type Workspace = { gitdir: string; oids: Set<string> };

const PACK_CACHE_BYTES = 32 * 1024 * 1024;

/**
 * A Bud's content as a git repository, stored as one packfile per head commit.
 *
 * History is linear: every change is one commit whose only parent is the
 * previous head. Nothing here checks who may read or change a Bud; callers
 * resolve ownership first.
 *
 * This is the only module that uses the git library.
 */
export class BudRepository {
  /** Packs never change once written, so they are cached by commit. */
  private readonly packs = new Map<Revision, Uint8Array>();
  private packBytes = 0;

  constructor(private readonly blobs: BlobStore, private readonly pointer: BudContentPointer) {}

  head(budId: BudId): Promise<Revision | null> {
    return this.pointer.get(budId);
  }

  /** Files at `at`; the head when omitted. A commit outside the Bud's history is `unknown_revision`. */
  async listFiles(budId: BudId, at?: Revision | null): Promise<FileEntry[]> {
    return this.read(budId, at, async (workspace, commit) => {
      const files = await this.files(workspace, commit);
      const entries: FileEntry[] = [];
      for (const [filePath, file] of files) {
        const { blob } = await git.readBlob({ fs, gitdir: workspace.gitdir, oid: file.oid });
        entries.push({ path: filePath, mode: file.mode, size: blob.byteLength });
      }
      return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    }, []);
  }

  /** The file's text at `at` (the head when omitted), or null when there is no such file. */
  async readFile(budId: BudId, filePath: string, at?: Revision | null): Promise<string | null> {
    assertContentPath(filePath);
    return this.read(budId, at, async (workspace, commit) => {
      const file = (await this.files(workspace, commit)).get(filePath);
      return file ? this.text(workspace, file.oid) : null;
    }, null);
  }

  /** The text of every file at `at` (the head when omitted) whose path `wanted` accepts, by path. */
  async readFiles(budId: BudId, wanted: (path: string) => boolean, at?: Revision | null): Promise<Map<string, string>> {
    return this.read(budId, at, async (workspace, commit) => {
      const texts = new Map<string, string>();
      for (const [filePath, file] of await this.files(workspace, commit)) {
        if (wanted(filePath)) texts.set(filePath, await this.text(workspace, file.oid));
      }
      return texts;
    }, new Map());
  }

  /** Commits newest first, starting at the head or just before `before`. */
  async log(budId: BudId, options: { before?: Revision | null; limit: number }): Promise<CommitInfo[]> {
    return this.read(budId, null, async (workspace, head) => {
      let from: Revision | null = head;
      if (options.before) {
        await this.assertKnown(workspace, options.before);
        from = (await git.readCommit({ fs, gitdir: workspace.gitdir, oid: options.before })).commit.parent[0] ?? null;
      }
      const commits: CommitInfo[] = [];
      while (from && commits.length < options.limit) {
        const info = await this.info(workspace, from);
        commits.push(info);
        from = info.parent;
      }
      return commits;
    }, []);
  }

  /** What `commit` changed against its parent. */
  async diff(budId: BudId, commit: Revision): Promise<{ info: CommitInfo; files: FileDiff[] }> {
    const result = await this.read(budId, null, async workspace => {
      await this.assertKnown(workspace, commit);
      const info = await this.info(workspace, commit);
      const after = await this.files(workspace, commit);
      const before = info.parent ? await this.files(workspace, info.parent) : new Map<string, TreeFile>();
      const files: FileDiff[] = [];
      for (const filePath of info.changedPaths) {
        const [old, next] = [before.get(filePath), after.get(filePath)];
        const [oldText, nextText] = [old ? await this.text(workspace, old.oid) : "", next ? await this.text(workspace, next.oid) : ""];
        files.push({
          path: filePath,
          status: !old ? "added" : !next ? "deleted" : "modified",
          patch: createTwoFilesPatch(old ? `a/${filePath}` : "/dev/null", next ? `b/${filePath}` : "/dev/null", oldText, nextText),
        });
      }
      return { info, files };
    }, null);
    if (!result) throw new BudContentError("unknown_revision", `No such commit: ${commit}`);
    return result;
  }

  /**
   * Apply `changes` to the content at `expectedParent` as one commit and make
   * it the head. `stale_parent` when the head has moved; nothing is merged.
   */
  async commit(budId: BudId, input: CommitInput): Promise<Revision> {
    return (await this.prepareCommit(budId, input)).publish();
  }

  /** Store an immutable candidate. Only publish() makes it visible to readers. */
  async prepareCommit(budId: BudId, input: CommitInput) {
    for (const change of input.changes) assertContentPath(change.path);
    return this.prepare(budId, input.expectedParent, async workspace => {
      const files = input.expectedParent ? await this.files(workspace, input.expectedParent) : new Map<string, TreeFile>();
      for (const change of input.changes) {
        if (change.content === null) { files.delete(change.path); continue; }
        // A file cannot sit where a directory is, or under a path that is a file.
        for (const existing of files.keys()) {
          if (existing.startsWith(`${change.path}/`) || change.path.startsWith(`${existing}/`)) {
            throw new BudContentError("invalid_path", `${change.path} conflicts with ${existing}`);
          }
        }
        const oid = await git.writeBlob({ fs, gitdir: workspace.gitdir, blob: Buffer.from(change.content, "utf8") });
        workspace.oids.add(oid);
        files.set(change.path, { mode: change.mode ?? files.get(change.path)?.mode ?? "100644", oid });
      }
      return { tree: await this.writeTree(workspace, files), message: formatCommitMessage(input.summary, input.attribution) };
    }, input.attribution);
  }

  /** Make the content of the earlier commit `to` current again, as a new commit. */
  async restore(budId: BudId, input: { to: Revision; expectedParent: Revision | null; attribution: Attribution }): Promise<Revision> {
    const prepared = await this.prepare(budId, input.expectedParent, async workspace => {
      await this.assertKnown(workspace, input.to);
      const { commit } = await git.readCommit({ fs, gitdir: workspace.gitdir, oid: input.to });
      return {
        tree: commit.tree,
        message: formatCommitMessage(`Restore the version from ${input.to.slice(0, 7)}`, input.attribution, input.to),
      };
    }, input.attribution);
    return prepared.publish();
  }

  // --- internals ---

  private async prepare(
    budId: BudId,
    expectedParent: Revision | null,
    build: (workspace: Workspace) => Promise<{ tree: string; message: string }>,
    attribution: Attribution,
  ) {
    const head = await this.pointer.get(budId);
    if (head !== expectedParent) throw new BudContentError("stale_parent", "The Bud's content has changed", head);
    return this.withWorkspace(expectedParent, async workspace => {
      const { tree, message } = await build(workspace);
      if (expectedParent) {
        const parent = await git.readCommit({ fs, gitdir: workspace.gitdir, oid: expectedParent });
        if (parent.commit.tree === tree) throw new BudContentError("no_change", "The change leaves the content as it is", head);
      } else if ((await git.readTree({ fs, gitdir: workspace.gitdir, oid: tree })).tree.length === 0) {
        throw new BudContentError("no_change", "The change leaves the content as it is", head);
      }
      const timestamp = Math.floor(Date.now() / 1000);
      const commit = await git.writeCommit({ fs, gitdir: workspace.gitdir, commit: {
        message, tree, parent: expectedParent ? [expectedParent] : [],
        author: { ...authorFor(attribution), timestamp, timezoneOffset: 0 },
        committer: { ...COMMITTER, timestamp, timezoneOffset: 0 },
      } });
      workspace.oids.add(commit);
      // Publish order: the pack first, then the pointer. A lost race leaves an
      // unreferenced pack and changes nothing a reader can see.
      const { packfile } = await git.packObjects({ fs, gitdir: workspace.gitdir, oids: [...workspace.oids] });
      if (!packfile) throw new Error("bud_content_pack_failed");
      await this.blobs.put(packKey(commit), packfile);
      const publish = async (pointer = this.pointer) => {
        if (!(await pointer.advance(budId, expectedParent, commit))) {
          throw new BudContentError("stale_parent", "The Bud's content has changed", await pointer.get(budId));
        }
        this.remember(commit, packfile);
        return commit;
      };
      return { commit, parent: expectedParent, changedPaths: (await this.info(workspace, commit)).changedPaths, publish };
    });
  }

  /** Run `fn` against the Bud's head pack, reading at `at` or the head. `empty` is the answer for a Bud with no commit. */
  private async read<T>(budId: BudId, at: Revision | null | undefined, fn: (workspace: Workspace, commit: Revision) => Promise<T>, empty: T): Promise<T> {
    const head = await this.pointer.get(budId);
    if (!head) {
      if (at) throw new BudContentError("unknown_revision", `No such commit: ${at}`);
      return empty;
    }
    return this.withWorkspace(head, async workspace => {
      const commit = at ?? head;
      await this.assertKnown(workspace, commit);
      return fn(workspace, commit);
    });
  }

  /** A commit is only ever looked up among the objects of the Bud's own head pack. */
  private async assertKnown(workspace: Workspace, commit: Revision): Promise<void> {
    const unknown = new BudContentError("unknown_revision", `No such commit: ${commit}`);
    if (!OID.test(commit) || !workspace.oids.has(commit)) throw unknown;
    // The id of a file or directory in the pack is not a commit.
    const { type } = await git.readObject({ fs, gitdir: workspace.gitdir, oid: commit, format: "deflated" });
    if (type !== "commit") throw unknown;
  }

  /** A temporary bare git directory holding the pack of `commit` (or nothing), removed afterwards. */
  private async withWorkspace<T>(commit: Revision | null, fn: (workspace: Workspace) => Promise<T>): Promise<T> {
    const gitdir = await mkdtemp(path.join(os.tmpdir(), "bud-content-"));
    try {
      await git.init({ fs, gitdir, bare: true, defaultBranch: "main" });
      const oids = new Set<string>();
      if (commit) {
        const pack = await this.pack(commit);
        const file = `objects/pack/pack-${commit}.pack`;
        await mkdir(path.join(gitdir, "objects/pack"), { recursive: true });
        await writeFile(path.join(gitdir, file), pack);
        for (const oid of (await git.indexPack({ fs, dir: gitdir, gitdir, filepath: file })).oids) oids.add(oid);
      }
      return await fn({ gitdir, oids });
    } finally {
      await rm(gitdir, { recursive: true, force: true });
    }
  }

  private async pack(commit: Revision): Promise<Uint8Array> {
    const cached = this.packs.get(commit);
    if (cached) {
      // Most recently used last.
      this.packs.delete(commit);
      this.packs.set(commit, cached);
      return cached;
    }
    const pack = await this.blobs.get(packKey(commit));
    if (!pack) throw new BudContentError("content_missing", `The content for commit ${commit} is missing from the blob store`);
    this.remember(commit, pack);
    return pack;
  }

  private remember(commit: Revision, pack: Uint8Array): void {
    if (pack.byteLength > PACK_CACHE_BYTES || this.packs.has(commit)) return;
    this.packs.set(commit, pack);
    this.packBytes += pack.byteLength;
    for (const [oldest, bytes] of this.packs) {
      if (this.packBytes <= PACK_CACHE_BYTES) break;
      this.packs.delete(oldest);
      this.packBytes -= bytes.byteLength;
    }
  }

  /** Every file in a commit's tree, by full path. */
  private async files(workspace: Workspace, commit: Revision): Promise<Map<string, TreeFile>> {
    const files = new Map<string, TreeFile>();
    const walk = async (oid: string, prefix: string): Promise<void> => {
      for (const entry of (await git.readTree({ fs, gitdir: workspace.gitdir, oid })).tree) {
        const entryPath = `${prefix}${entry.path}`;
        if (entry.type === "tree") await walk(entry.oid, `${entryPath}/`);
        else if (entry.type === "blob") files.set(entryPath, { mode: entry.mode === "100755" ? "100755" : "100644", oid: entry.oid });
      }
    };
    await walk((await git.readCommit({ fs, gitdir: workspace.gitdir, oid: commit })).commit.tree, "");
    return files;
  }

  private async writeTree(workspace: Workspace, files: Map<string, TreeFile>): Promise<string> {
    type Node = { files: Map<string, TreeFile>; dirs: Map<string, Node> };
    const root: Node = { files: new Map(), dirs: new Map() };
    for (const [filePath, file] of files) {
      const segments = filePath.split("/");
      const name = segments.pop()!;
      let node = root;
      for (const segment of segments) {
        let next = node.dirs.get(segment);
        if (!next) { next = { files: new Map(), dirs: new Map() }; node.dirs.set(segment, next); }
        node = next;
      }
      node.files.set(name, file);
    }
    const write = async (node: Node): Promise<string> => {
      const tree = [
        ...[...node.files].map(([name, file]) => ({ mode: file.mode, path: name, oid: file.oid, type: "blob" as const })),
        ...await Promise.all([...node.dirs].map(async ([name, dir]) => ({ mode: "040000", path: name, oid: await write(dir), type: "tree" as const }))),
      ];
      const oid = await git.writeTree({ fs, gitdir: workspace.gitdir, tree });
      workspace.oids.add(oid);
      return oid;
    };
    return write(root);
  }

  private async text(workspace: Workspace, oid: string): Promise<string> {
    return Buffer.from((await git.readBlob({ fs, gitdir: workspace.gitdir, oid })).blob).toString("utf8");
  }

  private async info(workspace: Workspace, oid: Revision): Promise<CommitInfo> {
    const { commit } = await git.readCommit({ fs, gitdir: workspace.gitdir, oid });
    const parent = commit.parent[0] ?? null;
    const after = await this.files(workspace, oid);
    const before = parent ? await this.files(workspace, parent) : new Map<string, TreeFile>();
    const changedPaths = [...new Set([...before.keys(), ...after.keys()])]
      .filter(filePath => before.get(filePath)?.oid !== after.get(filePath)?.oid || before.get(filePath)?.mode !== after.get(filePath)?.mode)
      .sort();
    return { commit: oid, parent, ...parseCommitMessage(commit.message), committedAt: new Date(commit.committer.timestamp * 1000), changedPaths };
  }
}
