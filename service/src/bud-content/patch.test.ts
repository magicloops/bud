import assert from "node:assert/strict";
import { test } from "node:test";
import { applyHunks, applyPatch, parsePatch, PatchError, type PatchHunk } from "./patch.js";

const files = (initial: Record<string, string>) => async (path: string) => initial[path] ?? null;
const run = (patch: string, initial: Record<string, string> = {}) => applyPatch(parsePatch(patch), files(initial));
const fails = (code: string, path?: string) => (error: unknown) =>
  error instanceof PatchError && error.code === code && (path === undefined || error.path === path);

test("add, update and delete in one patch", async () => {
  const changes = await run(`*** Begin Patch
*** Add File: skills/deploy/SKILL.md
+---
+name: deploy
+---
+
+Steps.
*** Update File: BUD.md
@@
 # Rules
-Use npm.
+Use pnpm.
*** Delete File: old.md
*** End Patch`, { "BUD.md": "# Rules\nUse npm.\nBe brief.\n", "old.md": "x\n" });
  assert.deepEqual(changes, [
    { path: "skills/deploy/SKILL.md", content: "---\nname: deploy\n---\n\nSteps.\n" },
    { path: "BUD.md", content: "# Rules\nUse pnpm.\nBe brief.\n" },
    { path: "old.md", content: null },
  ]);
});

test("hunks: several in order, anchors, additions, blank lines and line endings", () => {
  const text = "one\ntwo\nthree\n\nfour\ntwo\nfive\n";
  const hunks = (patch: string) => (parsePatch(`*** Begin Patch\n*** Update File: f\n${patch}\n*** End Patch`)[0] as unknown as { hunks: PatchHunk[] }).hunks;
  // Two hunks: the second is found after the first, so the later "two" is the one changed.
  assert.equal(applyHunks("f", text, hunks("@@\n-one\n+ONE\n@@\n four\n-two\n+TWO")), "ONE\ntwo\nthree\n\nfour\nTWO\nfive\n");
  // An anchor moves the search start.
  assert.equal(applyHunks("f", text, hunks("@@ four\n-two\n+TWO")), "one\ntwo\nthree\n\nfour\nTWO\nfive\n");
  // Only additions: after the anchor, or at the end of the file.
  assert.equal(applyHunks("f", text, hunks("@@ three\n+inserted")), "one\ntwo\nthree\ninserted\n\nfour\ntwo\nfive\n");
  assert.equal(applyHunks("f", text, hunks("+last")), `${text}last\n`);
  assert.equal(applyHunks("f", "", hunks("+first")), "first\n");
  // A blank context line that lost its leading space still matches.
  assert.equal(applyHunks("f", text, hunks(" three\n\n-four\n+FOUR")), "one\ntwo\nthree\n\nFOUR\ntwo\nfive\n");
  // Trailing spaces do not stop a match; a missing final newline is kept.
  assert.equal(applyHunks("f", "a  \nb", hunks("-a\n+A")), "A\nb");
  assert.equal(applyHunks("f", "a\r\nb\r\n", hunks("-b\n+B")), "a\nB\n");
  // Removing every line leaves an empty file.
  assert.equal(applyHunks("f", "only\n", hunks("-only")), "");
});

test("a patch that does not apply names the file and changes nothing", async () => {
  await assert.rejects(run("*** Begin Patch\n*** Update File: BUD.md\n-Use yarn.\n+Use pnpm.\n*** End Patch", { "BUD.md": "Use npm.\n" }), fails("patch_does_not_apply", "BUD.md"));
  await assert.rejects(run("*** Begin Patch\n*** Update File: BUD.md\n@@ missing\n+x\n*** End Patch", { "BUD.md": "Use npm.\n" }), fails("patch_does_not_apply", "BUD.md"));
  await assert.rejects(run("*** Begin Patch\n*** Update File: gone.md\n-a\n+b\n*** End Patch"), fails("patch_does_not_apply", "gone.md"));
  await assert.rejects(run("*** Begin Patch\n*** Delete File: gone.md\n*** End Patch"), fails("patch_does_not_apply", "gone.md"));
  await assert.rejects(run("*** Begin Patch\n*** Add File: BUD.md\n+x\n*** End Patch", { "BUD.md": "y\n" }), fails("patch_does_not_apply", "BUD.md"));
  // The second hunk must be found after the first.
  await assert.rejects(run("*** Begin Patch\n*** Update File: f\n@@\n-b\n+B\n@@\n-a\n+A\n*** End Patch", { f: "a\nb\n" }), fails("patch_does_not_apply", "f"));
});

test("moving a file", async () => {
  assert.deepEqual(await run("*** Begin Patch\n*** Update File: a.md\n*** Move to: b.md\n-x\n+y\n*** End Patch", { "a.md": "x\n" }),
    [{ path: "a.md", content: null }, { path: "b.md", content: "y\n" }]);
  assert.deepEqual(await run("*** Begin Patch\n*** Update File: a.md\n*** Move to: b.md\n*** End Patch", { "a.md": "x\n" }),
    [{ path: "a.md", content: null }, { path: "b.md", content: "x\n" }]);
  await assert.rejects(run("*** Begin Patch\n*** Update File: a.md\n*** Move to: b.md\n*** End Patch", { "a.md": "x\n", "b.md": "z\n" }), fails("patch_does_not_apply", "b.md"));
});

test("malformed patches are refused with a reason", () => {
  for (const bad of [
    "",
    "just text",
    "*** Begin Patch\n*** End Patch",
    "*** Begin Patch\n*** Update File: a\n*** End Patch",
    "*** Begin Patch\nstray\n*** End Patch",
    "*** Begin Patch\n*** Add File: a\nno plus\n*** End Patch",
    "*** Begin Patch\n*** Update File: a\n@@\n*bad marker\n*** End Patch",
    "*** Begin Patch\n*** Delete File: a\n-x\n*** End Patch",
    "*** Begin Patch\n*** Add File: a\n+x\n*** Add File: a\n+y\n*** End Patch",
    "*** Begin Patch\n*** Add File: a\n+x",
  ]) assert.throws(() => parsePatch(bad), fails("invalid_patch"), JSON.stringify(bad));
  // Surrounding blank lines and CRLF are tolerated; an empty new file is allowed.
  assert.deepEqual(parsePatch("\n*** Begin Patch\r\n*** Add File: a\r\n*** End Patch\r\n\n"), [{ kind: "add", path: "a", content: "" }]);
});

test("a patch cannot change one file twice", async () => {
  await assert.rejects(run("*** Begin Patch\n*** Update File: a.md\n*** Move to: b.md\n-x\n+y\n*** Add File: b.md\n+z\n*** End Patch", { "a.md": "x\n" }),
    fails("invalid_patch", "b.md"));
});
