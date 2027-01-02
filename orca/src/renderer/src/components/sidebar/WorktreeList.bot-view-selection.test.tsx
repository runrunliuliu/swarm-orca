// @vitest-environment happy-dom

vi.mock('@/components/confirmation-dialog-context', () => ({
  useConfirmationDialog: () => vi.fn().mockResolvedValue(false)
}))

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Repo } from '../../../../shared/repo-types'
import type { Worktree } from '../../../../shared/worktree/types'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mockStore = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  activateWorktreeFromSidebar: vi.fn(),
  openModal: vi.fn()
}))

type WorktreeListComponent = React.ComponentType<{
  scrollOffsetRef: React.RefObject<number>
  scrollAnchorRef: React.RefObject<unknown>
}>

let WorktreeList: WorktreeListComponent

vi.mock('@/store', () => {
  const useAppStore = Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector(mockStore.state),
    { getState: () => mockStore.state }
  )
  return { useAppStore }
})

vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: ({ startIndex, endIndex }: { startIndex: number; endIndex: number }) =>
    Array.from({ length: endIndex - startIndex + 1 }, (_, index) => startIndex + index),
  measureElement: () => 32,
  useVirtualizer: ({ count }: { count: number }) => ({
    elementsCache: new Map(),
    getTotalSize: () => count * 96,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: `row-${index}`,
        start: index * 96
      })),
    measureElement: vi.fn(),
    scrollToIndex: vi.fn()
  })
}))

vi.mock('@/hooks/useVirtualizedScrollAnchor', () => ({
  VIRTUALIZED_SCROLL_ANCHOR_RECORD_EVENT: 'orca:test-record-scroll-anchor',
  useVirtualizedScrollAnchor: vi.fn()
}))

vi.mock('./project-header-drag', () => ({
  useRepoHeaderDrag: () => ({
    state: { draggingRepoId: null, dropIndicatorY: null },
    onHandlePointerDown: vi.fn()
  }),
  isRepoHeaderActionTarget: () => false
}))

vi.mock('@/components/ui/hover-card', () => ({
  HoverCard: ({ children }: { children: ReactNode }) => <>{children}</>,
  HoverCardContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  HoverCardTrigger: ({ children }: { children: ReactNode }) => <>{children}</>
}))

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>
}))

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuSub: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>
}))

vi.mock('@/lib/sidebar-worktree-activation', () => ({
  activateWorktreeFromSidebar: mockStore.activateWorktreeFromSidebar
}))

vi.mock('@/lib/telemetry', () => ({ track: vi.fn() }))

vi.mock('@/lib/worktree-activation', () => ({
  activateAndRevealWorktree: vi.fn()
}))

vi.mock('@/runtime/runtime-rpc-client', () => ({
  getActiveRuntimeTarget: () => ({ kind: 'local' }),
  callRuntimeRpc: vi.fn()
}))

vi.mock('./WorktreeCardAgents', () => ({
  default: () => <div>Agent row</div>,
  SUPPRESS_WORKTREE_LIST_SCROLL_ADJUSTMENT_EVENT: 'orca:test-suppress-scroll-adjustment'
}))

// Why: the real card surface owns data-worktree-card-active; the mock mirrors the
// attribute contract so selection-state assertions exercise the row/option DOM.
vi.mock('./WorktreeCard', async () => {
  const ReactModule = await import('react')
  const MockWorktreeCard = ReactModule.memo(function WorktreeCard({
    worktree,
    isActiveSurface = false,
    activeSurfaceVariant = 'primary'
  }: {
    worktree: Worktree
    isActiveSurface?: boolean
    activeSurfaceVariant?: string
  }) {
    return (
      <div
        data-mock-worktree-card={worktree.id}
        data-worktree-card-surface=""
        data-worktree-card-active={isActiveSurface ? activeSurfaceVariant : undefined}
      />
    )
  })
  return { default: MockWorktreeCard }
})

function makeRepo(): Repo {
  return {
    id: 'repo-1',
    path: '/tmp/sidebar-selection',
    displayName: 'sidebar-selection',
    badgeColor: '#999999',
    addedAt: 1
  }
}

function makeWorktree(args: { id: string; displayName: string; sortOrder: number }): Worktree {
  return {
    id: args.id,
    instanceId: `${args.id}-instance`,
    repoId: 'repo-1',
    path: `/tmp/sidebar-selection/${args.id}`,
    displayName: args.displayName,
    branch: `${args.id}-branch`,
    head: 'abc123',
    isBare: false,
    isMainWorktree: false,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: args.sortOrder,
    lastActivityAt: args.sortOrder
  }
}

function setWorktreeListState(overrides: Record<string, unknown> = {}): void {
  const repo = makeRepo()
  mockStore.state = {
    activeModal: '',
    activeView: 'terminal',
    activeWorktreeId: null,
    agentStatusByPaneKey: {},
    agentStatusEpoch: 0,
    browserTabsByWorktree: {},
    clearPendingRevealSidebarRow: vi.fn(),
    clearPendingRevealWorktreeId: vi.fn(),
    collapsedGroups: new Set<string>(),
    deleteStateByWorktreeId: {},
    detectedWorktreesByRepo: {},
    fetchFolderWorkspacePathStatus: vi.fn(),
    fetchHostedReviewForBranch: vi.fn(),
    fetchIssue: vi.fn(),
    fetchLinearIssue: vi.fn(),
    filterRepoIds: [],
    folderWorkspacePathStatuses: {},
    folderWorkspaces: [],
    getFolderWorkspacePathStatusCacheKey: (request: unknown) => JSON.stringify(request),
    getFreshFolderWorkspacePathStatus: vi.fn(() => null),
    gitConflictOperationByWorktree: {},
    groupBy: 'none',
    hideDefaultBranchWorkspace: false,
    hostedReviewCache: {},
    issueCache: {},
    linearIssueCache: {},
    linearStatus: null,
    migrationUnsupportedByPtyId: {},
    openModal: mockStore.openModal,
    openSettingsPage: vi.fn(),
    openSettingsTarget: null,
    openTaskPage: vi.fn(),
    pendingRevealSidebarRow: null,
    pendingRevealWorktree: null,
    prCache: {},
    projectGroups: [],
    ptyIdsByTabId: {},
    recordFeatureInteraction: vi.fn(),
    remoteBranchConflictByWorktreeId: {},
    reorderRepos: vi.fn(),
    reportVisibleGitHubPRRefreshCandidates: vi.fn(),
    repos: [repo],
    retainedAgentsByPaneKey: {},
    revealWorktreeInSidebar: vi.fn(),
    runtimePaneTitlesByTabId: {},
    setFilterRepoIds: vi.fn(),
    setHideDefaultBranchWorkspace: vi.fn(),
    setRenamingWorktreeId: vi.fn(),
    setShowSleepingWorkspaces: vi.fn(),
    setSortBy: vi.fn(),
    setWorktreesPinnedAndReveal: vi.fn(),
    settings: null,
    showSleepingWorkspaces: true,
    sortBy: 'manual',
    sortEpoch: 0,
    sshConnectedGeneration: 0,
    sshConnectionStates: new Map(),
    sshTargetLabels: new Map(),
    tabsByWorktree: {},
    terminalLayoutsByTabId: {},
    toggleCollapsedGroup: vi.fn(),
    updateRepo: vi.fn(),
    updateWorktreeMeta: vi.fn(),
    updateWorktreesMeta: vi.fn(),
    workspaceHostScope: 'all',
    workspacePortScan: null,
    workspaceStatuses: [],
    worktreeCardProperties: ['status', 'pr', 'comment'],
    worktreeLineageById: {},
    worktreesByRepo: {
      [repo.id]: [
        makeWorktree({ id: 'wt-a', displayName: 'alpha', sortOrder: 20 }),
        makeWorktree({ id: 'wt-b', displayName: 'beta', sortOrder: 10 })
      ]
    },
    ...overrides
  }
}

const mountedRoots: Root[] = []

async function renderList(root: Root): Promise<void> {
  await act(async () => {
    root.render(
      <WorktreeList scrollOffsetRef={{ current: 0 }} scrollAnchorRef={{ current: null }} />
    )
  })
}

function optionFor(container: HTMLElement, worktreeId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[role="option"][data-worktree-id="${worktreeId}"]`)
}

function activeMarks(container: HTMLElement): string[] {
  const marks: string[] = []
  container
    .querySelectorAll<HTMLElement>('[role="option"][aria-current="page"]')
    .forEach((option) => marks.push(`option:${option.dataset.worktreeId}`))
  container
    .querySelectorAll<HTMLElement>('[data-worktree-card-surface][data-worktree-card-active]')
    .forEach((surface) =>
      marks.push(
        `surface:${surface.closest('[data-worktree-id]')?.getAttribute('data-worktree-id')}`
      )
    )
  return marks
}

describe('WorktreeList sidebar selection vs full-page views', () => {
  beforeAll(async () => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the memoized default export only differs from ComponentType in its exotic-component wrapper; the test renders it with the two ref props it declares.
    WorktreeList = (await import('./WorktreeList')).default as WorktreeListComponent
  }, 60_000)

  beforeEach(() => {
    vi.clearAllMocks()
    setWorktreeListState()
  })

  afterEach(async () => {
    await act(async () => {
      for (const root of mountedRoots.splice(0)) {
        root.unmount()
      }
    })
    document.body.innerHTML = ''
  })

  it('clears the project card selection when the BOT view opens and restores it on return', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    mountedRoots.push(root)

    mockStore.state = { ...mockStore.state, activeWorktreeId: 'wt-a' }
    await renderList(root)

    expect(optionFor(container, 'wt-a')?.getAttribute('aria-current')).toBe('page')
    expect(activeMarks(container)).toEqual(
      expect.arrayContaining([expect.stringContaining('wt-a')])
    )

    // Why: openBotPage keeps activeWorktreeId so the terminal can be restored;
    // the sidebar must still drop every project-card highlight.
    mockStore.state = { ...mockStore.state, activeView: 'bot' }
    await renderList(root)

    expect(activeMarks(container)).toEqual([])

    mockStore.state = { ...mockStore.state, activeView: 'terminal' }
    await renderList(root)

    expect(optionFor(container, 'wt-a')?.getAttribute('aria-current')).toBe('page')
    expect(activeMarks(container).length).toBeGreaterThan(0)
  })

  it('sweeps stale imperative active marks the vdom never owned', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    mountedRoots.push(root)

    // Why: with no active worktree the rows' vdom carries no active attributes,
    // so an imperative mark survives React reconciliation until the sweep runs.
    await renderList(root)
    const { markSidebarWorktreeActiveImmediately } = await import('./worktree-list/rows/option-dom')
    markSidebarWorktreeActiveImmediately('wt-a')
    expect(optionFor(container, 'wt-a')?.getAttribute('aria-current')).toBe('page')

    mockStore.state = { ...mockStore.state, activeView: 'bot' }
    await renderList(root)

    expect(activeMarks(container)).toEqual([])
  })

  it('renders repo group headers as 36px rows led by the collapse chevron', async () => {
    setWorktreeListState({ groupBy: 'repo' })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    mountedRoots.push(root)

    await renderList(root)

    const affordance = container.querySelector<HTMLElement>(
      '[data-repo-header-collapse-affordance]'
    )
    expect(affordance).not.toBeNull()
    const headerRow = affordance!.closest<HTMLElement>('[role="button"]')
    expect(headerRow?.className).toContain('h-9')
    // Why: the spec puts arrow+icon+name on one collapse surface, so the
    // chevron must be the leading element inside the header's title area.
    expect(affordance!.parentElement?.firstElementChild).toBe(affordance)
    expect(headerRow?.textContent).toContain('sidebar-selection')
  })
})
