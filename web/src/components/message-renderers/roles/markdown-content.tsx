import { memo, useMemo, type ReactNode } from 'react'
import {
  Streamdown,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  type Components,
  type ControlsConfig,
  type PluginConfig,
} from 'streamdown'
import { createCodePlugin } from '@streamdown/code'
import { mermaid } from '@streamdown/mermaid'
import { math } from '@streamdown/math'
import remarkBreaks from 'remark-breaks'
import { ProxyLink } from './proxy-link'
import { FileText } from 'lucide-react'
import { InlineCode } from '@/components/ui/inline-code'
import { filePathCandidateDisplayPath } from '@/lib/file-paths'
import type { MessageContentRendererProps } from '../types'
import {
  budFileLink,
  type AllowedFilePathKind,
  createFileOpenClickHandler,
  getMarkdownLinkAction,
  getInlineCodeFileCandidate,
} from './markdown-file-actions'

type MarkdownContentProps = MessageContentRendererProps & {
  inertLocalLinks?: boolean
  allowedFilePathKinds?: readonly AllowedFilePathKind[]
}

const codePlugin = createCodePlugin({ themes: ['github-dark', 'github-dark'] })
const streamdownPlugins: PluginConfig = { code: codePlugin, mermaid, math }
const streamdownControls: ControlsConfig = {
  code: { copy: true, download: false },
  table: { copy: true, download: false, fullscreen: false },
  mermaid: { copy: true, download: false, fullscreen: true, panZoom: false },
}
const streamdownRemarkPlugins = [...Object.values(defaultRemarkPlugins), remarkBreaks]

// mdast-util-to-hast synthesizes a trailing "\n" on every fenced code
// block's text (`node.value + '\n'`). Streamdown trims it for DISPLAY but
// feeds the raw string to its copy/download controls, so "Copy Code" pasted
// an extra newline. Strip that one synthetic newline from `pre > code` text
// nodes before Streamdown sees it; rendering is unaffected (already
// trimmed) and the copied text becomes byte-exact.
type HastNode = {
  type?: string
  tagName?: string
  value?: string
  children?: HastNode[]
}
const rehypeStripCodeTrailingNewline = () => (tree: HastNode) => {
  const visit = (node: HastNode) => {
    if (node.tagName === 'pre') {
      for (const child of node.children ?? []) {
        if (child.tagName !== 'code') {
          continue
        }
        const text = child.children?.[0]
        if (text?.type === 'text' && typeof text.value === 'string' && text.value.endsWith('\n')) {
          text.value = text.value.slice(0, -1)
        }
      }
      return // code blocks don't nest
    }
    for (const child of node.children ?? []) {
      visit(child)
    }
  }
  visit(tree)
}
const streamdownRehypePlugins = [
  ...Object.values(defaultRehypePlugins),
  rehypeStripCodeTrailingNewline,
]

/**
 * Shared markdown renderer for assistant and user messages.
 * Includes streaming-safe Markdown, GFM, code highlighting, Mermaid, math, and Bud file actions.
 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  fileActions,
  isStreaming = false,
  inertLocalLinks = false,
  allowedFilePathKinds,
}: MarkdownContentProps) {
  const components = useMemo<Components>(() => ({
    inlineCode: ({ children }) => {
      const inlineText = reactNodeText(children)
      const bud = !inertLocalLinks && budFileLink(inlineText)
      if (bud) return <a href={bud} className="underline"><InlineCode>{children}</InlineCode></a>
      const fileCandidate = getInlineCodeFileCandidate(inlineText, fileActions, {
        allowedPathKinds: allowedFilePathKinds,
      })
      if (fileActions && fileCandidate) {
        const displayPath = filePathCandidateDisplayPath(fileCandidate)
        return (
          <span className="align-baseline [overflow-wrap:anywhere]">
            <InlineCode className="max-w-full [overflow-wrap:anywhere]">{children}</InlineCode>
            <button
              type="button"
              onClick={createFileOpenClickHandler(fileActions, fileCandidate)}
              className="ml-1 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded border border-border bg-background align-text-bottom text-muted-foreground transition hover:bg-muted hover:text-foreground"
              title={`Open ${displayPath}`}
              aria-label={`Open ${displayPath}`}
            >
              <FileText className="h-3 w-3" />
            </button>
          </span>
        )
      }
      return <InlineCode>{children}</InlineCode>
    },
    a: ({ href, children }) => {
      const bud = !inertLocalLinks && budFileLink(href)
      if (bud) return <a href={bud} className="text-accent underline">{children}</a>
      const linkAction = getMarkdownLinkAction(href, fileActions, {
        inertLocalLinks,
        allowedPathKinds: allowedFilePathKinds,
      })
      if (fileActions && linkAction.kind === 'file') {
        const displayPath = filePathCandidateDisplayPath(linkAction.candidate)
        const label = reactNodeText(children) || displayPath
        return (
          <button
            type="button"
            onClick={createFileOpenClickHandler(fileActions, linkAction.candidate)}
            // Inline flow (not flex) with the icon TRAILING the label: long
            // paths wrap mid-string and the icon rides the last fragment
            // instead of stranding on its own row above the text.
            className="inline max-w-full cursor-pointer text-left align-baseline text-accent underline underline-offset-2 transition hover:text-accent/80"
            title={`Open ${displayPath}`}
            aria-label={`Open ${displayPath}`}
          >
            <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">{label}</span>
            <FileText className="ml-1 inline-block h-3.5 w-3.5 align-[-2px]" />
          </button>
        )
      }
      if (linkAction.kind !== 'external') {
        return (
          <span className="text-muted-foreground underline decoration-dotted underline-offset-2">
            {children}
          </span>
        )
      }
      return (
        <ProxyLink href={linkAction.href}>{children}</ProxyLink>
      )
    },
  }), [allowedFilePathKinds, fileActions, inertLocalLinks])

  if (!content && !isStreaming) return null

  return (
    <Streamdown
      className="bud-markdown max-w-none text-sm leading-relaxed [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-semibold [&_p]:leading-relaxed"
      components={components}
      controls={streamdownControls}
      isAnimating={isStreaming}
      lineNumbers={false}
      mode={isStreaming ? 'streaming' : 'static'}
      plugins={streamdownPlugins}
      rehypePlugins={streamdownRehypePlugins}
      remarkPlugins={streamdownRemarkPlugins}
      skipHtml
    >
      {content}
    </Streamdown>
  )
})

function reactNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node)
  }
  if (Array.isArray(node)) {
    return node.map(reactNodeText).join('')
  }
  return ''
}
