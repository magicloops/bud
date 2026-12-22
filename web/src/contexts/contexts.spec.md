# contexts

React context providers for global application state.

## Purpose

Provides shared state across the component tree without prop drilling:
- Authenticated browser user/session state
- Bud online/offline status
- Layout preferences (thread panel visibility)

## Files

### `bud-route-context.tsx`

Route-scoped shared state for the `/$budId` workbench layout.

**Context Value**:
```typescript
{
  budLabel: string | null           // active Bud's name
  defaultMachineId: string | null   // active Bud's default machine; null when it has none
  buds: ApiBud[]                    // loaded Buds with accents: the listed ones, plus the active Bud when it is unlisted
  openMachineSettings: () => void   // machine grants for the active Bud
  refreshMachines: () => void       // invalidate current environment and model catalog
  machineRevision: number           // owner feed, foreground or manual refresh
  openAddMachine: () => void        // opens the add-machine flow with the active Bud preselected
  threads: ThreadSummary[]
  upsertThreadSummary: (thread) => void   // a row with `listed: false` is removed from the list instead
  patchThreadSummary: (threadId, patch) => void
  removeThreadSummary: (threadId) => void
  forkThread: (threadId) => void    // forks a thread of the active Bud and opens the fork
  forkingThreadId: string | null    // the thread whose fork is in flight (one at a time)
}
```

**Exports**:
- `BudRouteContext` - Raw React context used by the Bud route provider
- `useBudRouteContext()` - Consumer hook for nested thread routes

**Usage**:
- `/$budId.tsx` provides the mutable thread-summary state
- `/$budId/$threadId.tsx` consumes it to merge canonical thread detail, streamed `thread.title` updates, and optimistic model-preference patches into the thread list and top bar

### `auth-session-context.tsx`

Authenticated browser-session context object and consumer hook.

**Exports**:
- `AuthSessionContext`
- `useAuthSession()`
- `AuthSessionContextValue` type

### `auth-session-provider.tsx`

Authenticated browser-session provider seeded from the root route loader.

**Context Value**:
```typescript
{
  currentUser: ApiCurrentUser | null
  isAuthenticated: boolean
  setCurrentUser: (user: ApiCurrentUser | null) => void
}
```

**Provider**: `AuthSessionProvider`

**Hook**: `useAuthSession()`

**Behavior**:
- Receives `initialCurrentUser` from `__root.tsx`
- Keeps the app shell aware of the current authenticated user
- Powers the authenticated empty-state and login-route bounce behavior

### `bud-status-context.tsx`

Bud-status context object and consumer hook.

**Exports**:
- `BudStatusContext`
- `useBudStatus()`
- `BudStatus` / `BudStatusContextValue` types

### `bud-status-provider.tsx`

Real-time online/offline status per Bud. Presence is a machine fact: the
provider stores live status per machine id and derives each Bud's status from
its default machine (`budStatusesFromMachines` in `lib/bud-machine.ts`), so one
machine's presence reaches every Bud whose default machine it is. A Bud with no
live presence yet (or no machine) has no entry; consumers fall back to the
loaded row.

**Type**: `BudStatus = 'online' | 'offline'`

**Context Value**:
```typescript
{
  statuses: Record<string, BudStatus>  // budId → status of its default machine
  machineStatuses: Record<string, BudStatus>  // machineId → live status; absent until seen (use `machineStatus` in lib/bud-machine.ts)
  updateMachineStatus: (machineId: string, status: BudStatus) => void
  setBuds: (buds) => void              // the loaded Buds (`/$budId` layout), for the machine → Bud mapping
}
```

**Provider**: `BudStatusProvider`

**Hook**: `useBudStatus()`

Presence reaches the provider from three places: the owner feed's
`machine_presence` events (`useThreadList` in the `/$budId` layout,
`useMachinePresence` on `/machines`), so status updates with no terminal open;
the terminal stream's `terminal.machine_online` / `terminal.machine_offline`;
and rows the machines page has just loaded.

**Usage**:
```typescript
// In component receiving terminal presence (`terminal.machine_online` carries `machine_id`)
const { updateMachineStatus } = useBudStatus()
updateMachineStatus(machineId, 'online')

// In BudRail displaying status
const { statuses } = useBudStatus()
const isOnline = statuses[bud.id] === 'online'
```

### `layout-context.tsx`

Layout context object and consumer hook.

**Exports**:
- `LayoutContext`
- `useLayout()`
- `LayoutContextValue` type

### `layout-provider.tsx`

Layout UI preferences with persistence.

**Context Value**:
```typescript
{
  threadPanelOpen: boolean
  setThreadPanelOpen: (open: boolean) => void
  toggleThreadPanel: () => void
}
```

**Provider**: `LayoutProvider`

**Hook**: `useLayout()`

**Persistence**: Saves to `localStorage.threadPanelOpen`

**Default**: `true` (panel open)

**Usage**:
```typescript
// In WorkspaceTopBar
const { toggleThreadPanel } = useLayout()
<Button onClick={toggleThreadPanel}>Menu</Button>

// In BudLayout
const { threadPanelOpen } = useLayout()
{threadPanelOpen && <ThreadPanel ... />}
```

## Provider Tree

Contexts are wrapped at the app root:
```tsx
<ThemeProvider>
  <AuthSessionProvider>
    <LayoutProvider>
      <BudStatusProvider>
        <RouterProvider />
      </BudStatusProvider>
    </LayoutProvider>
  </AuthSessionProvider>
</ThemeProvider>
```

## Dependencies

| Import | Purpose |
|--------|---------|
| `react` | Context API |

---

*Referenced by: [../src.spec.md](../src.spec.md)*
