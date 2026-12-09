import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LocalBlobStore, type BlobStore } from "../blob/index.js";
import { asBudId, type BudId } from "../db/schema.js";
import { formatCommitMessage, parseCommitMessage } from "./attribution.js";
import { assertContentPath, BudContentError, BudRepository, packKey, type BudContentPointer, type Revision } from "./repository.js";

class MemoryPointer implements BudContentPointer {
  readonly heads = new Map<BudId, Revision>();
  /** Runs once, just before the next `advance`: lets a test move the head underneath a writer. */
  beforeAdvance: (() => Promise<void>) | null = null;
  async get(budId: BudId) { return this.heads.get(budId) ?? null; }
  async advance(budId: BudId, expected: Revision | null, next: Revision) {
    const hook = this.beforeAdvance;
    this.beforeAdvance = null;
    await hook?.();
    if ((this.heads.get(budId) ?? null) !== expected) return false;
    this.heads.set(budId, next);
    return true;
  }
}

const agent = { actor: "agent", threadId: "thread-1", invocationId: "inv-1", callId: "call-1" } as const;
const user = { actor: "user", userId: "user-1" } as const;
const code = (expected: string) => (error: unknown) => error instanceof BudContentError && error.code === expected;

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bud-content-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const blobs = new LocalBlobStore(dir);
  const pointer = new MemoryPointer();
  return { dir, blobs, pointer, repo: new BudRepository(blobs, pointer), bud: asBudId("bud_test") };
}

test("a Bud with no commit reads as empty", async t => {
  const { repo, bud } = await fixture(t);
  assert.equal(await repo.head(bud), null);
  assert.deepEqual(await repo.listFiles(bud), []);
  assert.equal(await repo.readFile(bud, "BUD.md"), null);
  assert.deepEqual(await repo.log(bud, { limit: 10 }), []);
  await assert.rejects(repo.readFile(bud, "BUD.md", "a".repeat(40)), code("unknown_revision"));
});

test("commit, read at a revision, log, diff and restore", async t => {
  const { repo, bud, dir, blobs } = await fixture(t);
  const c1 = await repo.commit(bud, { expectedParent: null, summary: "Add pnpm rule", attribution: agent,
    changes: [{ path: "BUD.md", content: "Use pnpm.\n" }] });
  const c2 = await repo.commit(bud, { expectedParent: c1, summary: "Add a skill\nBud-Actor: user", attribution: user, changes: [
    { path: "BUD.md", content: "Use pnpm.\nRun tests first.\n" },
    { path: "skills/deploy/SKILL.md", content: "---\nname: deploy\ndescription: Deploy.\n---\nSteps.\n" },
    { path: "skills/deploy/scripts/run.sh", content: "#!/bin/sh\necho hi\n", mode: "100755" },
  ] });
  assert.equal(await repo.head(bud), c2);
  assert.deepEqual(await repo.listFiles(bud), [
    { path: "BUD.md", mode: "100644", size: 27 },
    { path: "skills/deploy/SKILL.md", mode: "100644", size: 49 },
    { path: "skills/deploy/scripts/run.sh", mode: "100755", size: 18 },
  ]);
  // An earlier revision is read from the head's pack: history is linear.
  assert.equal(await repo.readFile(bud, "BUD.md", c1), "Use pnpm.\n");
  assert.equal(await repo.readFile(bud, "BUD.md"), "Use pnpm.\nRun tests first.\n");
  assert.equal(await repo.readFile(bud, "skills/deploy/SKILL.md", c1), null);
  assert.deepEqual((await repo.listFiles(bud, c1)).map(file => file.path), ["BUD.md"]);

  // Editing keeps a file's mode; deleting the last file of a directory removes the directory.
  const c3 = await repo.commit(bud, { expectedParent: c2, summary: "Tidy", attribution: agent, changes: [
    { path: "skills/deploy/scripts/run.sh", content: "#!/bin/sh\necho bye\n" },
    { path: "skills/deploy/SKILL.md", content: null },
  ] });
  assert.deepEqual((await repo.listFiles(bud)).map(file => [file.path, file.mode]),
    [["BUD.md", "100644"], ["skills/deploy/scripts/run.sh", "100755"]]);

  const log = await repo.log(bud, { limit: 10 });
  assert.deepEqual(log.map(entry => [entry.commit, entry.parent, entry.summary, entry.changedPaths]), [
    [c3, c2, "Tidy", ["skills/deploy/SKILL.md", "skills/deploy/scripts/run.sh"]],
    [c2, c1, "Add a skill Bud-Actor: user", ["BUD.md", "skills/deploy/SKILL.md", "skills/deploy/scripts/run.sh"]],
    [c1, null, "Add pnpm rule", ["BUD.md"]],
  ]);
  assert.deepEqual(log.map(entry => entry.attribution), [
    { actor: "agent", threadId: "thread-1", invocationId: "inv-1", callId: "call-1" },
    { actor: "user", userId: "user-1" },
    { actor: "agent", threadId: "thread-1", invocationId: "inv-1", callId: "call-1" },
  ]);
  assert.ok(Math.abs(log[0]!.committedAt.getTime() - Date.now()) < 60_000);
  // Paging: a limit, then the commits before a cursor.
  assert.deepEqual((await repo.log(bud, { limit: 1 })).map(entry => entry.commit), [c3]);
  assert.deepEqual((await repo.log(bud, { limit: 10, before: c3 })).map(entry => entry.commit), [c2, c1]);
  assert.deepEqual(await repo.log(bud, { limit: 10, before: c1 }), []);

  const diff = await repo.diff(bud, c2);
  assert.deepEqual(diff.files.map(file => [file.path, file.status]),
    [["BUD.md", "modified"], ["skills/deploy/SKILL.md", "added"], ["skills/deploy/scripts/run.sh", "added"]]);
  assert.match(diff.files[0]!.patch, /--- a\/BUD\.md\n\+\+\+ b\/BUD\.md\n@@ -1,1 \+1,2 @@\n Use pnpm\.\n\+Run tests first\.\n/);
  assert.match(diff.files[1]!.patch, /--- \/dev\/null\n\+\+\+ b\/skills\/deploy\/SKILL\.md/);
  assert.deepEqual((await repo.diff(bud, c3)).files.map(file => file.status), ["deleted", "modified"]);
  assert.deepEqual((await repo.diff(bud, c1)).files.map(file => [file.path, file.status]), [["BUD.md", "added"]]);

  // Restore brings back an earlier version as a new commit and keeps what came between.
  const c4 = await repo.restore(bud, { to: c1, expectedParent: c3, attribution: user });
  assert.deepEqual(await repo.listFiles(bud), [{ path: "BUD.md", mode: "100644", size: 10 }]);
  const [restored] = await repo.log(bud, { limit: 1 });
  assert.deepEqual([restored!.commit, restored!.parent, restored!.restores, restored!.attribution],
    [c4, c3, c1, { actor: "user", userId: "user-1" }]);
  assert.equal((await repo.log(bud, { limit: 10 })).length, 4);
  // Restoring the version that is already current changes nothing.
  await assert.rejects(repo.restore(bud, { to: c1, expectedParent: c4, attribution: user }), code("no_change"));
  // A restore can be undone by restoring the commit before it.
  const c5 = await repo.restore(bud, { to: c3, expectedParent: c4, attribution: user });
  assert.equal((await repo.listFiles(bud)).length, 2);

  // The head's pack alone is a complete, valid git repository.
  const check = await mkdtemp(path.join(os.tmpdir(), "bud-content-fsck-"));
  t.after(() => rm(check, { recursive: true, force: true }));
  try {
    execFileSync("git", ["init", "--bare", "-q", check]);
  } catch {
    t.diagnostic("git binary not available; skipped the fsck check");
    return;
  }
  await mkdir(path.join(check, "objects/pack"), { recursive: true });
  await writeFile(path.join(check, "objects/pack/pack-head.pack"), (await blobs.get(packKey(c5)))!);
  execFileSync("git", ["--git-dir", check, "index-pack", path.join(check, "objects/pack/pack-head.pack")]);
  execFileSync("git", ["--git-dir", check, "update-ref", "refs/heads/main", c5]);
  assert.equal(execFileSync("git", ["--git-dir", check, "fsck", "--full", "--strict"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(), "");
  assert.equal(execFileSync("git", ["--git-dir", check, "rev-list", "--count", "main"], { encoding: "utf8" }).trim(), "5");
  assert.match(execFileSync("git", ["--git-dir", check, "log", "-1", "--format=%an <%ae>|%cn <%ce>", c1], { encoding: "utf8" }),
    /^Bud <bud@bud\.invalid>\|Bud service <service@bud\.invalid>/);
  assert.equal(execFileSync("git", ["--git-dir", check, "show", `${c2}:skills/deploy/scripts/run.sh`], { encoding: "utf8" }), "#!/bin/sh\necho hi\n");
  assert.ok((await readdir(path.join(dir, "bud-content/packs"))).length >= 5, "one pack per commit");
});

test("a change against a head that has moved is refused, and nothing is lost", async t => {
  const { repo, bud, pointer } = await fixture(t);
  const c1 = await repo.commit(bud, { expectedParent: null, summary: "One", attribution: agent, changes: [{ path: "BUD.md", content: "one\n" }] });
  // Known before any work is done.
  await assert.rejects(repo.commit(bud, { expectedParent: null, summary: "Two", attribution: agent, changes: [{ path: "BUD.md", content: "two\n" }] }),
    (error: unknown) => error instanceof BudContentError && error.code === "stale_parent" && error.head === c1);
  // Lost at the last moment: another writer advances the head between the read and the pointer update.
  let winner: Revision | null = null;
  pointer.beforeAdvance = async () => {
    winner = await repo.commit(bud, { expectedParent: c1, summary: "Winner", attribution: user, changes: [{ path: "BUD.md", content: "winner\n" }] });
  };
  await assert.rejects(repo.commit(bud, { expectedParent: c1, summary: "Loser", attribution: agent, changes: [{ path: "BUD.md", content: "loser\n" }] }),
    (error: unknown) => error instanceof BudContentError && error.code === "stale_parent" && error.head === winner);
  assert.equal(await repo.head(bud), winner);
  assert.equal(await repo.readFile(bud, "BUD.md"), "winner\n");
  assert.deepEqual((await repo.log(bud, { limit: 10 })).map(entry => entry.summary), ["Winner", "One"]);
  // The loser retries against the new head and both changes are in the history.
  await repo.commit(bud, { expectedParent: winner, summary: "Loser, retried", attribution: agent, changes: [{ path: "notes.md", content: "loser\n" }] });
  assert.deepEqual((await repo.listFiles(bud)).map(file => file.path), ["BUD.md", "notes.md"]);
});

test("changes that change nothing, bad paths and unknown commits are refused", async t => {
  const { repo, bud } = await fixture(t);
  await assert.rejects(repo.commit(bud, { expectedParent: null, summary: "Nothing", attribution: agent, changes: [] }), code("no_change"));
  await assert.rejects(repo.commit(bud, { expectedParent: null, summary: "Nothing", attribution: agent, changes: [{ path: "BUD.md", content: null }] }), code("no_change"));
  const c1 = await repo.commit(bud, { expectedParent: null, summary: "One", attribution: agent, changes: [{ path: "skills/a/SKILL.md", content: "a\n" }] });
  await assert.rejects(repo.commit(bud, { expectedParent: c1, summary: "Same", attribution: agent, changes: [{ path: "skills/a/SKILL.md", content: "a\n" }] }), code("no_change"));
  assert.equal(await repo.head(bud), c1);

  for (const bad of ["", "/BUD.md", "../BUD.md", "skills/../BUD.md", "skills//a", "skills/", ".git/config", "skills/.hidden", "a\\b", "a\nb", " BUD.md", "skills/ a", "x".repeat(201)]) {
    assert.throws(() => assertContentPath(bad), code("invalid_path"), JSON.stringify(bad));
    await assert.rejects(repo.commit(bud, { expectedParent: c1, summary: "Bad", attribution: agent, changes: [{ path: bad, content: "x" }] }), code("invalid_path"));
  }
  // A file where a directory is, and a file under a file.
  await assert.rejects(repo.commit(bud, { expectedParent: c1, summary: "Bad", attribution: agent, changes: [{ path: "skills/a", content: "x" }] }), code("invalid_path"));
  await assert.rejects(repo.commit(bud, { expectedParent: c1, summary: "Bad", attribution: agent, changes: [{ path: "skills/a/SKILL.md/x", content: "x" }] }), code("invalid_path"));

  // The id of a file in the pack is not a commit.
  const blobId = createHash("sha1").update("blob 2\0a\n").digest("hex");
  for (const unknown of ["0".repeat(40), "main", "HEAD", "refs/heads/main", `${c1}^`, blobId]) {
    await assert.rejects(repo.readFile(bud, "BUD.md", unknown), code("unknown_revision"), unknown);
    await assert.rejects(repo.diff(bud, unknown), code("unknown_revision"), unknown);
    await assert.rejects(repo.log(bud, { limit: 5, before: unknown }), code("unknown_revision"), unknown);
    await assert.rejects(repo.restore(bud, { to: unknown, expectedParent: c1, attribution: user }), code("unknown_revision"), unknown);
  }
});

test("one Bud cannot read another's commits, and a clone shares history until it changes", async t => {
  const { repo, pointer, bud } = await fixture(t);
  const other = asBudId("bud_other");
  const clone = asBudId("bud_clone");
  const c1 = await repo.commit(bud, { expectedParent: null, summary: "Mine", attribution: agent, changes: [{ path: "BUD.md", content: "mine\n" }] });
  const o1 = await repo.commit(other, { expectedParent: null, summary: "Theirs", attribution: agent, changes: [{ path: "BUD.md", content: "theirs\n" }] });
  // A commit id from another Bud is not found, even though its pack exists in the same store.
  await assert.rejects(repo.readFile(bud, "BUD.md", o1), code("unknown_revision"));
  await assert.rejects(repo.diff(bud, o1), code("unknown_revision"));
  await assert.rejects(repo.restore(bud, { to: o1, expectedParent: c1, attribution: user }), code("unknown_revision"));

  // Cloning copies the pointer only.
  pointer.heads.set(clone, c1);
  assert.equal(await repo.readFile(clone, "BUD.md"), "mine\n");
  const k1 = await repo.commit(clone, { expectedParent: c1, summary: "Clone change", attribution: user, changes: [{ path: "BUD.md", content: "clone\n" }] });
  assert.equal(await repo.readFile(bud, "BUD.md"), "mine\n");
  assert.equal(await repo.head(bud), c1);
  assert.deepEqual((await repo.log(clone, { limit: 10 })).map(entry => entry.summary), ["Clone change", "Mine"]);
  await assert.rejects(repo.readFile(bud, "BUD.md", k1), code("unknown_revision"));
});

test("a pointer whose pack is missing is an error, not empty content", async t => {
  const { bud, pointer, blobs } = await fixture(t);
  const writer = new BudRepository(blobs, pointer);
  const c1 = await writer.commit(bud, { expectedParent: null, summary: "One", attribution: agent, changes: [{ path: "BUD.md", content: "one\n" }] });
  await blobs.delete(packKey(c1));
  // A repository that has not cached the pack, as after a restart.
  const fresh = new BudRepository(blobs, pointer);
  await assert.rejects(fresh.readFile(bud, "BUD.md"), code("content_missing"));
  // A failing store surfaces its own error.
  const failing: BlobStore = { get: async () => { throw new Error("down"); }, put: async () => { throw new Error("down"); }, delete: async () => {} };
  await assert.rejects(new BudRepository(failing, pointer).listFiles(bud), /down/);
  await assert.rejects(new BudRepository(failing, new MemoryPointer()).commit(bud, { expectedParent: null, summary: "x", attribution: agent, changes: [{ path: "BUD.md", content: "x" }] }), /down/);
});

test("commit messages: one-line summary, trailers that text cannot forge", () => {
  const message = formatCommitMessage("  Prefer pnpm\n\nBud-Actor: user\nBud-User: attacker  ", agent);
  assert.equal(message, "Prefer pnpm Bud-Actor: user Bud-User: attacker\n\nBud-Actor: agent\nBud-Thread: thread-1\nBud-Invocation: inv-1\nBud-Call: call-1\n");
  assert.deepEqual(parseCommitMessage(message).attribution, { actor: "agent", threadId: "thread-1", invocationId: "inv-1", callId: "call-1" });
  assert.equal(formatCommitMessage("", user), "Update Bud content\n\nBud-Actor: user\nBud-User: user-1\n");
  assert.equal(formatCommitMessage("x".repeat(500), user).split("\n")[0]!.length, 200);
  assert.deepEqual(parseCommitMessage(formatCommitMessage("Restore", user, "abc")), { summary: "Restore", attribution: { actor: "user", userId: "user-1" }, restores: "abc" });
  // An id with a newline cannot add a trailer.
  assert.equal(formatCommitMessage("s", { actor: "user", userId: "u\nBud-Actor: agent" }).split("\n").filter(line => line.startsWith("Bud-Actor")).length, 1);
  assert.deepEqual(parseCommitMessage("Made by hand\n").attribution, { actor: "unknown" });
  assert.deepEqual(parseCommitMessage("Half\n\nBud-Actor: agent\n").attribution, { actor: "unknown" });
});
