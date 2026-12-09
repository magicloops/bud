/** Pure helpers for the Bud content page. */
import type { ApiBudContentCommit } from '@/lib/api-types'

export const BUD_MD_PATH = 'BUD.md'
export const SKILL_NAME_MAX_LENGTH = 64
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Why `name` cannot be a skill's name, or null when it can. `existing` are the Bud's current skills. */
export function skillNameProblem(name: string, existing: readonly string[] = []): string | null {
  if (!name) return 'Give the skill a name.'
  if (name.length > SKILL_NAME_MAX_LENGTH) return `Use at most ${SKILL_NAME_MAX_LENGTH} characters.`
  if (!SKILL_NAME.test(name)) return 'Use lowercase letters, digits and single hyphens, like deploy-site.'
  if (existing.includes(name)) return 'This Bud already has a skill with that name.'
  return null
}

export const skillFilePath = (skill: string, file = 'SKILL.md') => `skills/${skill}/${file}`

/** A file's path inside its skill: `skills/deploy/scripts/run.sh` → `scripts/run.sh`. */
export const pathInSkill = (skill: string, path: string) => path.startsWith(`skills/${skill}/`) ? path.slice(`skills/${skill}/`.length) : path

const FILE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/

/** Why `file` cannot be added to a skill, or null. `file` is relative to the skill's folder. */
export function skillFileProblem(file: string, existing: readonly string[] = []): string | null {
  if (!file) return 'Give the file a name.'
  if (file.length > 120) return 'Use a shorter name.'
  if (!file.split('/').every((segment) => FILE_SEGMENT.test(segment))) return 'Use letters, digits, dots, hyphens and underscores, with / between folders.'
  if (existing.includes(file)) return 'That file already exists.'
  return null
}

/** The starting text of a new skill: the two fields every skill needs, then its instructions. */
export const skillTemplate = (name: string) =>
  `---\nname: ${name}\ndescription: Say what this skill does and when to use it.\n---\n\nWrite the instructions for this skill here.\n`

/** Who made a change, in the page's words. */
export function changeActorLabel(commit: Pick<ApiBudContentCommit, 'actor'>, budName: string): string {
  if (commit.actor === 'user') return 'You'
  if (commit.actor === 'agent') return budName
  return 'Unknown'
}

export type DiffLine = { kind: 'added' | 'removed' | 'context' | 'hunk'; text: string }

/** The lines of a unified diff worth showing: from the first `@@` on, each tagged for styling. File headers are dropped. */
export function diffLines(patch: string): DiffLine[] {
  const lines = patch.replace(/\n$/, '').split('\n')
  const start = lines.findIndex((line) => line.startsWith('@@'))
  if (start === -1) return []
  return lines.slice(start).filter((line) => !line.startsWith('\\ No newline')).map((line) => ({
    kind: line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'context',
    text: line,
  }))
}

/** The address of a Bud's content page, optionally opened at one change. */
export const budContentHref = (budId: string, commit?: string | null) =>
  `/${encodeURIComponent(budId)}/content${commit ? `?commit=${encodeURIComponent(commit)}` : ''}`

/**
 * What a settled `bud_apply_patch` tool row changed: the version it made, the
 * Bud's own one-line reason, and the files. Null for any other row, a call
 * still in flight, and a refused patch.
 */
export function budPatchResult(payload: Record<string, unknown> | null | undefined): { commit: string; summary: string | null; paths: string[] } | null {
  if (!payload || payload.tool !== 'bud_apply_patch' || payload.kind !== 'bud_content' || payload.ok !== true) return null
  if (typeof payload.commit !== 'string' || !payload.commit) return null
  const args = payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args as Record<string, unknown> : {}
  return {
    commit: payload.commit,
    summary: typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : null,
    paths: Array.isArray(payload.changed_paths) ? payload.changed_paths.filter((path): path is string => typeof path === 'string') : [],
  }
}
