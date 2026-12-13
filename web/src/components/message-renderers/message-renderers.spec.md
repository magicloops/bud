# message-renderers

Modular rendering system for chat message content.

## Purpose

Provides a registry-based system for rendering message content based on:
1. **Role** - Who sent the message or display artifact (user, assistant, reasoning)
2. **Tool** - What tool was called (`terminal.send`, `terminal.observe`, etc.)

This allows easy extension by adding new renderer components.

## Files

### `index.ts`

Main entry point with lookup functions.

**Exports**:
- `getToolContentRenderer(toolName)` - Get renderer for a tool
- `getRoleContentRenderer(role)` - Get renderer for a role
- Type re-exports from `types.ts`

**Usage**:
```typescript
const ToolRenderer = getToolContentRenderer('terminal.send')
if (ToolRenderer) {
  return <ToolRenderer payload={toolPayload} />
}
```

### `types.ts`

TypeScript type definitions.

**Tool Renderers**:
```typescript
type ToolContentRendererProps = {
  payload: Record<string, unknown>
}
type ToolContentRenderer = ComponentType<ToolContentRendererProps>
```

**Message Renderers**:
```typescript
type MessageContentRendererProps = {
  content: string
  fileActions?: MessageFileActionContext
  isStreaming?: boolean
}
type MessageContentRenderer = ComponentType<MessageContentRendererProps>
```

`MessageFileActionContext` lets parent routes attach explicit user-click handlers for parsed file references. Renderers receive candidate metadata and source message identity but must not open sessions while rendering.
`isStreaming` lets a role renderer use the same component for live assistant drafts and persisted static rows.

## Consumers and action-semantics boundaries

Renderers are mounted from two places: top-level timeline rows
(`ChatTimeline`) and inside collapsed agent-work groups
(`AgentWorkGroup`, design/web-agent-work-collapse.md). The Markdown
file-open/link affordances are gated on the `fileActions` prop, which only
final assistant rows receive — reasoning rows, intermediate assistant
commentary, and everything rendered inside a work group never get it, so
grouping cannot widen action semantics (mobile-parity boundary). Work-group
rows expose no copy button; per-message copy stays on top-level rows only. Live
commentary is a stable top-level Markdown host until final consolidation. Activity
details mount only on item expansion. Final classification changes streaming props,
not the final message key or renderer type; typography minimum height is owned by
the chat layout, not the shared Markdown renderer.

## Subfolders

### `roles/` → [roles/roles.spec.md](./roles/roles.spec.md)

Role-based renderers (user, assistant, reasoning). Uses Streamdown-backed Markdown with streaming/static modes and muted display treatment for reasoning artifacts.

### `tools/` → [tools/tools.spec.md](./tools/tools.spec.md)

Tool-specific renderers for the revised terminal contract and structured agent prompts. Shows send/observe calls with concise summaries, surfaces evidence-based `terminal.send` state, tags terminal results with their terminal handle when a thread has several, renders `terminal.open` / `close` / `list` results, and renders completed `ask_user_questions` Q/A summaries.

## Extension Pattern

To add a new renderer:

1. **For a new role** (e.g., `system`):
   ```typescript
   // roles/system.tsx
   export function SystemContent({ content }: MessageContentRendererProps) { ... }

   // roles/index.ts
   export const roleContentRenderers = {
     ...existing,
     system: SystemContent,
   }
   ```

2. **For a new tool** (e.g., `file.read`):
   ```typescript
   // tools/file-read.tsx
   export function FileReadContent({ payload }: ToolContentRendererProps) { ... }

   // tools/index.ts
   export const toolContentRenderers = {
     ...existing,
     'file.read': FileReadContent,
   }
   ```

---

*Referenced by: [../components.spec.md](../components.spec.md)*

## Bud content links

The [role renderers](roles/roles.spec.md) route mirror paths in links and
inline code to the viewer-authorized Bud content page. The service
repository supplies the file even when its machine is offline.
