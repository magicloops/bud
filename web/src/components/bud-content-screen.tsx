import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { BudContentEditor } from '@/components/bud-content-editor'
import { BudContentHistory } from '@/components/bud-content-history'
import { ConfirmDialog } from '@/components/ui/dialog'
import {
  describeBudContentError,
  getBudContent,
  getBudContentFile,
  isStaleContentError,
  saveBudContent,
} from '@/lib/bud-content-api'
import {
  BUD_MD_PATH,
  pathInSkill,
  skillFilePath,
  skillFileProblem,
  skillNameProblem,
  skillTemplate,
} from '@/lib/bud-content'
import type { ApiBudContent, ApiBudContentWrite } from '@/lib/api-types'
import './settings-layout.css'

export type BudContentTab = 'instructions' | 'skills' | 'history'

type BudContentScreenProps = {
  budId: string
  budName: string
  /** Rendered above the heading (the way back to the Bud's threads). */
  navigation?: ReactNode
  /** A change to open in the history, from a link to it. */
  initialCommit?: string | null
  initialPath?: string
  onOpenThread?: (budId: string, threadId: string) => void
}

type Message = { error: boolean; text: string } | null

const TABS: Array<{ id: BudContentTab; label: string }> = [
  { id: 'instructions', label: 'Instructions' },
  { id: 'skills', label: 'Skills' },
  { id: 'history', label: 'History' },
]

const STALE_TEXT = 'This Bud’s content changed just now, so nothing was changed. The page has been updated; try again.'

/**
 * A Bud's own content: its instructions (`BUD.md`), its skills, and the
 * history of changes to both. The owner edits here; the Bud edits the same
 * files itself, so everything is read again after a write and when the window
 * regains focus.
 */
export function BudContentScreen({ budId, budName, navigation, initialPath, initialCommit = null, onOpenThread }: BudContentScreenProps) {
  const [content, setContent] = useState<ApiBudContent | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [tab, setTab] = useState<BudContentTab>(initialPath ? (initialPath === BUD_MD_PATH ? 'instructions' : 'skills') : initialCommit ? 'history' : 'instructions')
  const [linkedPath, setLinkedPath] = useState(initialPath)
  const [historyKey, setHistoryKey] = useState(0)
  const [message, setMessage] = useState<Message>(null)
  const requestRef = useRef(0)

  /** Reads the content again. Resolves to it, or rejects when it cannot be read. */
  const reload = useCallback(async (): Promise<ApiBudContent> => {
    const request = ++requestRef.current
    try {
      const next = await getBudContent(budId)
      // An older read never replaces a newer one.
      if (request === requestRef.current) {
        setContent(next)
        setLoadError(false)
      }
      return next
    } catch (error) {
      if (request === requestRef.current) setLoadError(true)
      throw error
    }
  }, [budId])

  const refresh = useCallback(() => {
    void reload().catch(() => {})
    setHistoryKey((value) => value + 1)
  }, [reload])

  useEffect(() => { void reload().catch(() => {}) }, [reload])
  useEffect(() => { if (initialCommit && !initialPath) setTab('history') }, [initialCommit, initialPath])
  // The Bud can change its own files at any time and nothing announces it.
  useEffect(() => {
    if (typeof window === 'undefined') return
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])

  /** What to do after a write: say so, and read everything again. */
  const written = useCallback((text: string) => () => {
    setMessage({ error: false, text })
    refresh()
  }, [refresh])

  return (
    <div className="settings-surface h-full overflow-y-auto p-4 text-foreground sm:p-6">
      <div className="mx-auto flex max-w-4xl flex-col gap-5">
        {navigation}
        <div>
          <h1 className="text-2xl font-bold">{budName}: instructions and skills</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            What this Bud is told at the start of every conversation, and the skills it can load. You can edit them here, and the Bud can edit them itself.
            A change reaches new conversations at once and running ones when they next compact.
          </p>
        </div>

        <div role="tablist" aria-label="Bud content" className="flex flex-wrap gap-2">
          {TABS.map((entry) => (
            <button key={entry.id} type="button" role="tab" aria-selected={tab === entry.id} aria-current={tab === entry.id ? 'page' : undefined}
              onClick={() => { setTab(entry.id); setLinkedPath(undefined); setMessage(null) }}>
              {entry.label}
            </button>
          ))}
        </div>

        {message && <p role={message.error ? 'alert' : 'status'} className="text-sm font-semibold">{message.text}</p>}
        {loadError && (
          <p role="alert" className="text-sm">
            Could not load this Bud’s content. <button type="button" onClick={refresh}>Try again</button>
          </p>
        )}
        {content === null && !loadError && <p role="status" className="text-sm">Loading…</p>}

        {content && linkedPath && initialCommit && (
          <PinnedFile budId={budId} path={linkedPath} commit={initialCommit} />
        )}
        {content && linkedPath && !initialCommit && !content.files.some(file => file.path === linkedPath) &&
          <p role="status">This file is not in this version.</p>}
        {content && !(linkedPath && initialCommit) && tab === 'instructions' && (
          <section aria-label="Instructions" className="space-y-3">
            {content.commit === null && (
              <div className="rounded-xl border-2 border-border bg-[var(--background)] p-4 text-sm">
                <p className="font-semibold">This Bud has no instructions of its own yet.</p>
                <p className="mt-1 text-muted-foreground">
                  Write standing instructions below, such as how you like things done or what to remember about a project.
                  The Bud also adds to them itself when you tell it something it should keep.
                </p>
              </div>
            )}
            <BudContentEditor
              budId={budId}
              path={BUD_MD_PATH}
              label="This Bud’s instructions"
              loadedCommit={content.commit}
              loadedText={content.bud_md}
              onSaved={written('Instructions saved.')}
              onStale={refresh}
              onLoadCurrent={async () => { const next = await reload(); setHistoryKey((value) => value + 1); return { commit: next.commit, text: next.bud_md } }}
            />
          </section>
        )}

        {content && !(linkedPath && initialCommit) && tab === 'skills' && (
          <SkillsSection initialPath={linkedPath} budId={budId} content={content} onWritten={written} onStale={() => { setMessage({ error: true, text: STALE_TEXT }); refresh() }}
            onError={(text) => setMessage({ error: true, text })} reload={reload} />
        )}

        {content && tab === 'history' && (
          <BudContentHistory
            budId={budId}
            budName={budName}
            currentCommit={content.commit}
            refreshKey={historyKey}
            initialCommit={initialCommit}
            onOpenThread={onOpenThread}
            onRestored={written('That version is current again.')}
            onStale={refresh}
          />
        )}
      </div>
    </div>
  )
}

type SkillsSectionProps = {
  initialPath?: string
  budId: string
  content: ApiBudContent
  onWritten: (text: string) => (write: ApiBudContentWrite) => void
  onStale: () => void
  onError: (text: string) => void
  reload: () => Promise<ApiBudContent>
}

function SkillsSection({ initialPath, budId, content, onWritten, onStale, onError, reload }: SkillsSectionProps) {
  const [selected, setSelected] = useState<string | null>(initialPath?.split("/")[1] ?? null)
  const [file, setFile] = useState<string | null>(initialPath?.split("/").slice(2).join("/") ?? null)
  const [newSkill, setNewSkill] = useState('')
  const [newSkillProblem, setNewSkillProblem] = useState<string | null>(null)
  const [newFile, setNewFile] = useState('')
  const [newFileProblem, setNewFileProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<{ kind: 'skill'; name: string } | { kind: 'file'; name: string; path: string } | null>(null)

  const skill = content.skills.find((entry) => entry.name === selected) ?? null
  const skillFiles = skill ? skill.files.map((path) => pathInSkill(skill.name, path)) : []
  // A skill opens on its SKILL.md; a file that has gone falls back to it.
  const openFile = skill ? (file && skillFiles.includes(file) ? file : skillFiles.includes('SKILL.md') ? 'SKILL.md' : skillFiles[0] ?? null) : null

  /** One write against the version on the page. A refused write changes nothing and the page is read again. */
  const write = async (changes: Array<{ path: string; content: string | null }>, done: string, fallback: string): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    try {
      onWritten(done)(await saveBudContent(budId, content.commit, changes))
      return true
    } catch (error) {
      if (isStaleContentError(error)) onStale()
      else onError(describeBudContentError(error, fallback))
      return false
    } finally {
      setBusy(false)
    }
  }

  const addSkill = async (event: FormEvent) => {
    event.preventDefault()
    const name = newSkill.trim()
    const problem = skillNameProblem(name, content.skills.map((entry) => entry.name))
    setNewSkillProblem(problem)
    if (problem) return
    if (await write([{ path: skillFilePath(name), content: skillTemplate(name) }], `Skill ${name} added.`, 'Could not add the skill.')) {
      setNewSkill('')
      setSelected(name)
      setFile('SKILL.md')
    }
  }

  const addFile = async (event: FormEvent) => {
    event.preventDefault()
    if (!skill) return
    const name = newFile.trim()
    const problem = skillFileProblem(name, skillFiles)
    setNewFileProblem(problem)
    if (problem) return
    if (await write([{ path: skillFilePath(skill.name, name), content: '' }], `${name} added to ${skill.name}.`, 'Could not add the file.')) {
      setNewFile('')
      setFile(name)
    }
  }

  return (
    <section aria-label="Skills" className="space-y-4">
      <p className="text-sm text-muted-foreground">
        A skill is a set of instructions the Bud loads when a task calls for it. Each has a SKILL.md with a name and a description that tell the Bud when to use it.
      </p>
      {content.skills.length === 0 && <p className="text-sm">This Bud has no skills of its own yet.</p>}
      {content.skills.length > 0 && (
        <ul aria-label="This Bud’s skills" className="flex flex-wrap gap-2">
          {content.skills.map((entry) => (
            <li key={entry.name}>
              <button type="button" aria-pressed={selected === entry.name} aria-current={selected === entry.name ? 'true' : undefined}
                onClick={() => { setSelected(selected === entry.name ? null : entry.name); setFile(null); setNewFileProblem(null) }}>
                {entry.name}{entry.valid === false ? ' (needs fixing)' : ''}
              </button>
            </li>
          ))}
        </ul>
      )}
      {(content.built_in_skills?.length ?? 0) > 0 && (
        <div className="space-y-1 text-sm">
          <p className="text-muted-foreground">Every Bud also has these built-in skills. To change one for this Bud, add a skill with the same name.</p>
          <ul aria-label="Built-in skills" className="space-y-1">
            {content.built_in_skills!.map((entry) => (
              <li key={entry.name}>
                <span className="font-mono font-semibold">{entry.name}</span>
                {entry.replaced ? ' (replaced by this Bud’s own skill)' : `: ${entry.description}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      <form onSubmit={(event) => void addSkill(event)} className="flex flex-wrap items-end gap-2">
        <label className="text-sm">
          New skill name
          <input type="text" value={newSkill} autoComplete="off" spellCheck={false} placeholder="deploy-site"
            aria-invalid={newSkillProblem ? true : undefined}
            onChange={(event) => { setNewSkill(event.target.value); setNewSkillProblem(null) }}
            className="ml-2 bg-[var(--background)] font-mono text-sm" />
        </label>
        <button type="submit" disabled={busy || !newSkill.trim()}>{busy ? 'Working…' : 'Add skill'}</button>
        {newSkillProblem && <p role="alert" className="w-full text-sm font-semibold text-destructive">{newSkillProblem}</p>}
      </form>

      {skill && (
        <article aria-label={`Skill ${skill.name}`} className="space-y-3 rounded-xl border-2 border-border bg-[var(--background)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-mono text-lg font-semibold">{skill.name}</h2>
            <button type="button" onClick={() => setConfirm({ kind: 'skill', name: skill.name })} disabled={busy}>Delete skill</button>
          </div>
          {skill.valid === false
            ? <p role="alert" className="text-sm font-semibold text-destructive">The Bud cannot use this skill yet. {skill.problem}</p>
            : skill.description && <p className="text-sm text-muted-foreground">{skill.description}</p>}
          <ul aria-label={`Files in ${skill.name}`} className="flex flex-wrap gap-2">
            {skillFiles.map((name) => (
              <li key={name}>
                <button type="button" aria-pressed={openFile === name} aria-current={openFile === name ? 'true' : undefined}
                  className="font-mono" onClick={() => setFile(name)}>
                  {name}
                </button>
              </li>
            ))}
          </ul>
          <form onSubmit={(event) => void addFile(event)} className="flex flex-wrap items-end gap-2">
            <label className="text-sm">
              New file in this skill
              <input type="text" value={newFile} autoComplete="off" spellCheck={false} placeholder="notes.md"
                aria-invalid={newFileProblem ? true : undefined}
                onChange={(event) => { setNewFile(event.target.value); setNewFileProblem(null) }}
                className="ml-2 bg-[var(--background)] font-mono text-sm" />
            </label>
            <button type="submit" disabled={busy || !newFile.trim()}>Add file</button>
            {newFileProblem && <p role="alert" className="w-full text-sm font-semibold text-destructive">{newFileProblem}</p>}
          </form>
          {openFile && (
            <SkillFile
              key={`${skill.name}/${openFile}`}
              budId={budId}
              path={skillFilePath(skill.name, openFile)}
              commit={content.commit}
              onSaved={onWritten(`${openFile} saved.`)}
              onStale={() => void reload().catch(() => {})}
              onDelete={skillFiles.length > 1 && openFile !== 'SKILL.md' ? () => setConfirm({ kind: 'file', name: openFile, path: skillFilePath(skill.name, openFile) }) : undefined}
            />
          )}
        </article>
      )}

      {confirm?.kind === 'skill' && skill && (
        <ConfirmDialog
          title={`Delete ${confirm.name}?`}
          confirmLabel="Delete skill"
          busyLabel="Deleting…"
          onCancel={() => setConfirm(null)}
          describeError={(error) => isStaleContentError(error) ? STALE_TEXT : describeBudContentError(error, 'Could not delete the skill.')}
          onConfirm={async () => {
            try {
              onWritten(`Skill ${confirm.name} deleted.`)(await saveBudContent(budId, content.commit, skill.files.map((path) => ({ path, content: null }))))
              setConfirm(null)
              setSelected(null)
            } catch (error) {
              if (isStaleContentError(error)) void reload().catch(() => {})
              throw error
            }
          }}
        >
          <p>The skill and its {skill.files.length === 1 ? 'file are' : `${skill.files.length} files are`} removed from this Bud.</p>
          <p>You can bring it back from the history.</p>
        </ConfirmDialog>
      )}
      {confirm?.kind === 'file' && (
        <ConfirmDialog
          title={`Delete ${confirm.name}?`}
          confirmLabel="Delete file"
          busyLabel="Deleting…"
          onCancel={() => setConfirm(null)}
          describeError={(error) => isStaleContentError(error) ? STALE_TEXT : describeBudContentError(error, 'Could not delete the file.')}
          onConfirm={async () => {
            try {
              onWritten(`${confirm.name} deleted.`)(await saveBudContent(budId, content.commit, [{ path: confirm.path, content: null }]))
              setConfirm(null)
              setFile(null)
            } catch (error) {
              if (isStaleContentError(error)) void reload().catch(() => {})
              throw error
            }
          }}
        >
          <p>The file is removed from this skill. You can bring it back from the history.</p>
        </ConfirmDialog>
      )}
    </section>
  )
}

type SkillFileProps = {
  budId: string
  path: string
  /** The version on the page; the file is read again when it changes. */
  commit: string | null
  onSaved: (write: ApiBudContentWrite) => void
  onStale: () => void
  /** Absent for a skill's only file: delete the skill instead. */
  onDelete?: () => void
}

/** One file of a skill: read when opened, then edited like the instructions. */
function SkillFile({ budId, path, commit, onSaved, onStale, onDelete }: SkillFileProps) {
  const [loaded, setLoaded] = useState<{ commit: string; text: string } | null>(null)
  const [failed, setFailed] = useState(false)

  const read = useCallback(async (signal?: AbortSignal) => {
    const file = await getBudContentFile(budId, path, null, signal ? { signal } : undefined)
    return { commit: file.commit, text: file.content }
  }, [budId, path])

  useEffect(() => {
    const controller = new AbortController()
    read(controller.signal)
      .then((next) => { if (!controller.signal.aborted) { setLoaded(next); setFailed(false) } })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [read, commit])

  if (failed && !loaded) return <p role="alert" className="text-sm">Could not load {path}.</p>
  if (!loaded) return <p role="status" className="text-sm">Loading {path}…</p>
  return (
    <div className="space-y-2">
      <BudContentEditor
        budId={budId}
        path={path}
        label={path}
        loadedCommit={loaded.commit}
        loadedText={loaded.text}
        rows={14}
        onSaved={onSaved}
        onStale={onStale}
        onLoadCurrent={async () => { const next = await read(); setLoaded(next); return next }}
      />
      {onDelete && <button type="button" className="review-quiet" onClick={onDelete}>Delete this file</button>}
    </div>
  )
}

function PinnedFile({ budId, commit, path }: {budId: string; commit: string; path: string}) {
  const [text, setText] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    getBudContentFile(budId, path, commit, {signal: controller.signal})
      .then(file => { if (!controller.signal.aborted) setText(file.content) })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [budId, commit, path])
  return <section aria-label="Saved version" className="space-y-3">
    <p className="break-all font-mono text-sm">{path} · {commit.slice(0, 10)}</p>
    {failed ? <p role="alert">This file is unavailable in this version.</p> : text === null ?
      <p role="status">Loading…</p> : <pre className="overflow-auto rounded border p-4 text-sm">{text}</pre>}
  </section>
}
