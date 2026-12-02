import { useEffect, useId, useState } from 'react'
import { describeBudContentError, isStaleContentError, saveBudContent } from '@/lib/bud-content-api'
import type { ApiBudContentWrite } from '@/lib/api-types'

type BudContentEditorProps = {
  budId: string
  /** The file being edited, such as `BUD.md` or `skills/deploy/SKILL.md`. */
  path: string
  /** Names the text box for assistive technology. */
  label: string
  /** The version and text last read from the service. Null version: the Bud has no content yet. */
  loadedCommit: string | null
  loadedText: string
  rows?: number
  onSaved: (write: ApiBudContentWrite) => void
  /** A save was refused because the content changed; the page should read it again. */
  onStale: () => void
  /** Reads the current version and text, for replacing what is in the box. */
  onLoadCurrent: () => Promise<{ commit: string | null; text: string }>
}

/**
 * A plain text box for one of the Bud's files, saved against the version it
 * was opened at. If the content has changed since, the save is refused, the
 * person's text stays in the box, and they choose whether to replace it with
 * the current version. Nothing is overwritten on their behalf.
 */
export function BudContentEditor({
  budId, path, label, loadedCommit, loadedText, rows = 18, onSaved, onStale, onLoadCurrent,
}: BudContentEditorProps) {
  const [base, setBase] = useState({ commit: loadedCommit, text: loadedText })
  const [text, setText] = useState(loadedText)
  const [saving, setSaving] = useState(false)
  const [loadingCurrent, setLoadingCurrent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refused, setRefused] = useState(false)
  const [saved, setSaved] = useState(false)
  const noteId = useId()

  const dirty = text !== base.text
  // Unsaved text is never replaced by a newer version read in the background.
  useEffect(() => {
    if (text === base.text) {
      setBase({ commit: loadedCommit, text: loadedText })
      setText(loadedText)
    }
    // Only a newly read version moves the box; typing does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedCommit, loadedText])

  const behind = refused || (dirty && loadedCommit !== base.commit)

  const save = async () => {
    if (!dirty || saving) return
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      const write = await saveBudContent(budId, base.commit, [{ path, content: text }])
      setBase({ commit: write.commit, text })
      setRefused(false)
      setSaved(true)
      onSaved(write)
    } catch (err) {
      if (isStaleContentError(err)) {
        setRefused(true)
        onStale()
      } else {
        setError(describeBudContentError(err, 'Could not save.'))
      }
    } finally {
      setSaving(false)
    }
  }

  // Back to what the service has now, which may be newer than what the box was opened at.
  const discard = () => {
    setBase({ commit: loadedCommit, text: loadedText })
    setText(loadedText)
    setError(null)
  }

  const loadCurrent = async () => {
    if (loadingCurrent) return
    setLoadingCurrent(true)
    setError(null)
    try {
      const current = await onLoadCurrent()
      setBase(current)
      setText(current.text)
      setRefused(false)
    } catch (err) {
      setError(describeBudContentError(err, 'Could not load the current version.'))
    } finally {
      setLoadingCurrent(false)
    }
  }

  return (
    <div className="space-y-3">
      <textarea
        aria-label={label}
        aria-describedby={noteId}
        value={text}
        rows={rows}
        spellCheck={false}
        onChange={(event) => { setText(event.target.value); setSaved(false) }}
        className="block w-full bg-[var(--background)] font-mono text-sm leading-relaxed"
      />
      {behind && (
        <div role="alert" className="space-y-2 rounded-lg border-2 border-border p-3 text-sm">
          <p className="font-semibold">This Bud’s content has changed since you opened it.</p>
          <p>Your text is still here and has not been saved. To save it, load the current version and make your change again.</p>
          <button type="button" onClick={() => void loadCurrent()} disabled={loadingCurrent}>
            {loadingCurrent ? 'Loading…' : 'Discard my text and load the current version'}
          </button>
        </div>
      )}
      {error && <p role="alert" className="text-sm font-semibold text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void save()} disabled={!dirty || saving || behind}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        {dirty && !behind && (
          <button type="button" className="review-quiet" onClick={discard} disabled={saving}>
            Discard changes
          </button>
        )}
        <span id={noteId} role="status" className="text-sm text-muted-foreground">
          {dirty ? 'Unsaved changes' : saved ? 'Saved' : 'No unsaved changes'}
        </span>
      </div>
    </div>
  )
}
