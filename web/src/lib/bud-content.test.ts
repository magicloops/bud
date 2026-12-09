import test from 'node:test'
import assert from 'node:assert/strict'
import {
  budContentHref,
  budPatchResult,
  changeActorLabel,
  diffLines,
  pathInSkill,
  skillFilePath,
  skillFileProblem,
  skillNameProblem,
  skillTemplate,
} from './bud-content.ts'

test('skill names: lowercase letters, digits and single hyphens, at most 64, not already used', () => {
  for (const good of ['deploy', 'deploy-site', 'a1', 'x'.repeat(64)]) assert.equal(skillNameProblem(good), null, good)
  for (const bad of ['', 'Deploy', 'deploy_site', '-deploy', 'deploy-', 'a--b', 'a b', 'a/b', '../x', 'x'.repeat(65)]) {
    assert.equal(typeof skillNameProblem(bad), 'string', bad)
  }
  assert.match(skillNameProblem('deploy', ['deploy'])!, /already has a skill/)
})

test('skill files: plain relative names, no dot-leading or parent segments', () => {
  for (const good of ['notes.md', 'scripts/run.sh', 'a_b-c.txt']) assert.equal(skillFileProblem(good), null, good)
  for (const bad of ['', '.hidden', '../x', 'a//b', '/abs', 'a b', 'x/.git/config', 'y'.repeat(121)]) {
    assert.equal(typeof skillFileProblem(bad), 'string', bad)
  }
  assert.match(skillFileProblem('SKILL.md', ['SKILL.md'])!, /already exists/)
})

test('skill paths and the new-skill template', () => {
  assert.equal(skillFilePath('deploy'), 'skills/deploy/SKILL.md')
  assert.equal(skillFilePath('deploy', 'scripts/run.sh'), 'skills/deploy/scripts/run.sh')
  assert.equal(pathInSkill('deploy', 'skills/deploy/scripts/run.sh'), 'scripts/run.sh')
  assert.equal(pathInSkill('deploy', 'BUD.md'), 'BUD.md')
  assert.match(skillTemplate('deploy'), /^---\nname: deploy\ndescription: .+\n---\n\n/)
})

test('who made a change', () => {
  assert.equal(changeActorLabel({ actor: 'user' }, 'Scout'), 'You')
  assert.equal(changeActorLabel({ actor: 'agent' }, 'Scout'), 'Scout')
  assert.equal(changeActorLabel({ actor: 'unknown' }, 'Scout'), 'Unknown')
})

test('diff lines: headers dropped, each line tagged', () => {
  const patch = '===================================================================\n--- a/BUD.md\n+++ b/BUD.md\n@@ -1,2 +1,2 @@\n Use pnpm.\n-Be brief.\n+Be kind.\n\\ No newline at end of file\n'
  assert.deepEqual(diffLines(patch), [
    { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
    { kind: 'context', text: ' Use pnpm.' },
    { kind: 'removed', text: '-Be brief.' },
    { kind: 'added', text: '+Be kind.' },
  ])
  // A file added empty has no hunk.
  assert.deepEqual(diffLines('--- /dev/null\n+++ b/skills/a/x\n'), [])
})

test('the content page address', () => {
  assert.equal(budContentHref('bud_1'), '/bud_1/content')
  assert.equal(budContentHref('bud 1', 'abc'), '/bud%201/content?commit=abc')
})

test('a settled bud_apply_patch row: the version, the reason and the files; nothing for anything else', () => {
  const ok = { tool: 'bud_apply_patch', kind: 'bud_content', ok: true, commit: 'c1', changed_paths: ['BUD.md', 3], args: { summary: ' Prefer pnpm ', patch: '…' } }
  assert.deepEqual(budPatchResult(ok), { commit: 'c1', summary: 'Prefer pnpm', paths: ['BUD.md'] })
  assert.deepEqual(budPatchResult({ ...ok, args: undefined, changed_paths: undefined }), { commit: 'c1', summary: null, paths: [] })
  for (const other of [null, undefined, {}, { ...ok, ok: false }, { ...ok, tool: 'bud_read' }, { ...ok, kind: 'thread' }, { ...ok, commit: undefined }]) {
    assert.equal(budPatchResult(other), null)
  }
})
