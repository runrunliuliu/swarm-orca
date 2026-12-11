// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TuiAgent } from '../../../shared/tui-agent'

const mocks = vi.hoisted(() => {
  const defaultTuiAgent: TuiAgent | null = 'claude'
  const disabledTuiAgents: TuiAgent[] = []
  return {
    submitQuick: vi.fn(async () => {}),
    closeModal: vi.fn(),
    settings: { defaultTuiAgent, disabledTuiAgents }
  }
})

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: unknown) => unknown) =>
      selector({
        activeModal: 'new-workspace-composer',
        modalData: {},
        closeModal: mocks.closeModal,
        settings: mocks.settings,
        updateSettings: vi.fn(async () => {}),
        projects: [],
        repos: [],
        worktreesByRepo: {}
      }),
    { getState: () => ({}) }
  )
}))

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@/hooks/useComposerState', () => ({
  useComposerState: () => ({
    cardProps: {
      projectOptions: [],
      selectedProjectId: null,
      detectedAgentIds: null,
      smartNameSelection: null,
      selectedRepoIsGit: true
    },
    composerRef: { current: null },
    onComposerNodeChange: () => {},
    nameInputRef: { current: null },
    submitQuick: mocks.submitQuick,
    createDisabled: false,
    selectAddedProjectRepo: () => {}
  })
}))

vi.mock('@/hooks/use-peer-compose', () => ({
  usePeerCompose: () => ({ review: null, beginConfirm: vi.fn() })
}))

vi.mock('@/components/agent/AgentSettingsDialog', () => ({
  default: () => null
}))

vi.mock('@/components/NewWorkspaceComposerCard', () => ({
  default: (props: {
    quickAgent: TuiAgent | null
    onQuickAgentChange: (agent: TuiAgent | null) => void
    onRecommendedQuickAgentSelect?: (agent: TuiAgent, profile: string) => void
    onCreate: () => void
  }) => (
    <div>
      <span data-current-agent>{props.quickAgent ?? 'blank'}</span>
      <button
        type="button"
        data-pick-recommended
        onClick={() => props.onRecommendedQuickAgentSelect?.('codex', 'gpt-6.2-sol')}
      >
        pick recommended
      </button>
      <button
        type="button"
        data-pick-recommended-row
        // Why: the real combobox fires onValueChange before onRecommendedSelect; keep that order.
        onClick={() => {
          props.onQuickAgentChange('codex')
          props.onRecommendedQuickAgentSelect?.('codex', 'gpt-6.2-sol')
        }}
      >
        pick recommended row
      </button>
      <button type="button" data-pick-manual-same onClick={() => props.onQuickAgentChange('codex')}>
        pick manual same
      </button>
      <button type="button" data-create onClick={props.onCreate}>
        create
      </button>
    </div>
  )
}))

import NewWorkspaceComposerModal from './NewWorkspaceComposerModal'

describe('NewWorkspaceComposerModal recommended model override', () => {
  let container: HTMLDivElement | null = null
  let root: ReturnType<typeof createRoot> | null = null

  afterEach(() => {
    if (root) {
      act(() => root!.unmount())
      root = null
    }
    container?.remove()
    container = null
    mocks.submitQuick.mockClear()
  })

  it('passes recommended modelOverride on create and clears it when manually re-selecting the same agent', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root!.render(<NewWorkspaceComposerModal />)
    })

    act(() => {
      container!.querySelector<HTMLButtonElement>('[data-pick-recommended]')!.click()
    })
    expect(container.querySelector('[data-current-agent]')?.textContent).toBe('codex')

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-create]')!.click()
    })
    expect(mocks.submitQuick).toHaveBeenLastCalledWith(
      'codex',
      { mode: 'single', maxWorkers: 4 },
      { agent: 'codex', model: 'gpt-6.2-sol' }
    )

    act(() => {
      container!.querySelector<HTMLButtonElement>('[data-pick-manual-same]')!.click()
    })
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-create]')!.click()
    })
    expect(mocks.submitQuick).toHaveBeenLastCalledWith(
      'codex',
      { mode: 'single', maxWorkers: 4 },
      null
    )
  })

  it('keeps the recommended model when the row reports selection and recommendation in order', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root!.render(<NewWorkspaceComposerModal />)
    })

    act(() => {
      container!.querySelector<HTMLButtonElement>('[data-pick-recommended-row]')!.click()
    })
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-create]')!.click()
    })

    expect(mocks.submitQuick).toHaveBeenLastCalledWith(
      'codex',
      { mode: 'single', maxWorkers: 4 },
      { agent: 'codex', model: 'gpt-6.2-sol' }
    )
  })
})
