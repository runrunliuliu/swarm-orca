// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'

import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

// Radix Select needs pointer-capture APIs happy-dom lacks; the picker contract
// under test is "value in, onValueChange out", so the primitives are stubbed
// to plain buttons that fire the same callback.
vi.mock('@/components/ui/select', () => {
  const SelectContext = React.createContext<{
    value: string
    onValueChange: (value: string) => void
    disabled?: boolean
  }>({ value: '', onValueChange: () => {} })
  return {
    Select: ({
      value,
      onValueChange,
      disabled,
      children
    }: {
      value: string
      onValueChange: (value: string) => void
      disabled?: boolean
      children: React.ReactNode
    }) => {
      const contextValue = React.useMemo(
        () => ({ value, onValueChange, disabled }),
        [value, onValueChange, disabled]
      )
      return (
        <SelectContext.Provider value={contextValue}>{children}</SelectContext.Provider>
      )
    },
    SelectTrigger: ({ children, ...props }: React.ComponentProps<'button'>) => {
      const { value } = React.useContext(SelectContext)
      return (
        <button type="button" {...props} data-value={value}>
          {children}
        </button>
      )
    },
    SelectValue: ({ placeholder }: { placeholder?: string }) => {
      const { value } = React.useContext(SelectContext)
      return <span>{value === '' ? placeholder : value}</span>
    },
    SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
      const { onValueChange, disabled } = React.useContext(SelectContext)
      return (
        <button
          type="button"
          data-testid={`select-item-${value}`}
          disabled={disabled}
          onClick={() => onValueChange(value)}
        >
          {children}
        </button>
      )
    }
  }
})

import {
  TaskWorkbenchDeliverConfirm,
  type TaskWorkbenchDeliverConfirmValue
} from './task-workbench-deliver-confirm'

/**
 * The delivery confirmation (README §7.11.3 rules 2, 3, 6, §7.11.5).
 *
 * What this file owns: the panel the two entries share renders from its props
 * only — no dialog, no second solid primary, three required inputs, and the
 * frozen copy in the frozen places. Whether a launch actually starts is the
 * host's (TaskWorkbenchDelivery.deliver.test.tsx) and the launcher's
 * (task-workbench-deliver-launch.test.ts) business, so nothing here mocks a
 * store.
 *
 * Every expectation is a literal: the copy below is copied from
 * SHARED-CONTEXT's frozen key list, not derived from the component.
 */

afterEach(cleanup)

const DEFAULT_BRANCH_LABEL = 'Default · needs confirmation'
const REQUIRED_COPY = 'Choose a target branch first.'
const ARCHIVE_HINT =
  'The delivery agent archives this workspace after it reports; find it again under Show archived.'

function renderConfirm(
  props: Partial<Parameters<typeof TaskWorkbenchDeliverConfirm>[0]> = {}
): {
  onSubmit: ReturnType<typeof vi.fn>
  onCancel: ReturnType<typeof vi.fn>
  onClose: ReturnType<typeof vi.fn>
} {
  const onSubmit = vi.fn<(value: TaskWorkbenchDeliverConfirmValue) => void>()
  const onCancel = vi.fn<() => void>()
  const onClose = vi.fn<() => void>()
  render(
    <TaskWorkbenchDeliverConfirm
      heading="acme/web-app · feat/task-431"
      onSubmit={onSubmit}
      onCancel={onCancel}
      onClose={onClose}
      {...props}
    />
  )
  return { onSubmit, onCancel, onClose }
}

describe('task-workbench deliver confirm — a popover, not a modal', () => {
  it('renders the panel without a dialog role or an overlay', () => {
    renderConfirm()

    const panel = screen.getByTestId('task-workbench-deliver-confirm')
    expect(panel).toBeInTheDocument()
    // §7.11.3 rule 2: inline popover. A dialog would trap focus and give the
    // screen a second, modal primary.
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[aria-modal="true"]')).toBeNull()
  })

  it('adds no solid primary: submit is outline and nothing is filled', () => {
    renderConfirm()

    const submit = screen.getByTestId('task-workbench-deliver-submit')
    expect(submit).toHaveAttribute('data-variant', 'outline')
    // §7.4.2: the page header keeps the screen's only filled primary.
    const variants = screen
      .getByTestId('task-workbench-deliver-confirm')
      .querySelectorAll('[data-slot="button"]')
    expect(variants.length).toBeGreaterThan(0)
    for (const button of variants) {
      expect(['outline', 'ghost']).toContain(button.getAttribute('data-variant'))
    }
  })

  it('states the policy line and the archive-after hint', () => {
    renderConfirm()

    expect(
      screen.getByText(
        'Delivery integrates through a pull request; nothing is written to the primary checkout.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText(ARCHIVE_HINT)).toBeInTheDocument()
  })
})

describe('task-workbench deliver confirm — three required inputs', () => {
  it('pre-fills the default branch and labels it as a default that needs confirmation', () => {
    renderConfirm({ defaultTargetBranch: 'main' })

    expect(screen.getByTestId('task-workbench-deliver-target-branch')).toHaveValue('main')
    expect(screen.getByTestId('task-workbench-deliver-target-branch-default')).toHaveTextContent(
      DEFAULT_BRANCH_LABEL
    )
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeEnabled()
  })

  it('drops the default label once the reader types their own branch', () => {
    renderConfirm({ defaultTargetBranch: 'main' })

    fireEvent.change(screen.getByTestId('task-workbench-deliver-target-branch'), {
      target: { value: 'release/2026-11' }
    })

    expect(screen.getByTestId('task-workbench-deliver-target-branch')).toHaveValue('release/2026-11')
    expect(screen.queryByTestId('task-workbench-deliver-target-branch-default')).toBeNull()
  })

  it('blocks submit on an empty branch and says why', () => {
    const { onSubmit } = renderConfirm()

    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeDisabled()
    expect(screen.getByTestId('task-workbench-deliver-target-branch-required')).toHaveTextContent(
      REQUIRED_COPY
    )
    // Why the reason is also wired to the submit button: the disabled button is
    // not a tab stop, so the sentence has to be reachable from the one control
    // that is unavailable.
    expect(screen.getByTestId('task-workbench-deliver-submit')).toHaveAttribute(
      'aria-describedby',
      'task-workbench-deliver-target-branch-required'
    )

    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('defaults the integration mode to PR and switches on click', () => {
    renderConfirm({ defaultTargetBranch: 'main' })

    const group = screen.getByTestId('task-workbench-deliver-integration')
    expect(group).toHaveAttribute('role', 'radiogroup')
    const radios = screen.getAllByRole('radio')
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
      'false'
    ])
    expect(radios.map((radio) => radio.textContent)).toEqual(['PR', 'Local merge', 'Squash'])

    fireEvent.click(radios[2])
    expect(screen.getAllByRole('radio').map((radio) => radio.getAttribute('aria-checked'))).toEqual([
      'false',
      'false',
      'true'
    ])
  })

  it('leaves archive-after off by default and toggles it', () => {
    renderConfirm({ defaultTargetBranch: 'main' })

    const checkbox = screen.getByTestId('task-workbench-deliver-archive-after')
    expect(checkbox).toHaveAttribute('data-state', 'unchecked')

    fireEvent.click(checkbox)
    expect(screen.getByTestId('task-workbench-deliver-archive-after')).toHaveAttribute(
      'data-state',
      'checked'
    )
  })

  it('hands the three values to onSubmit, trimmed, and never launches anything itself', () => {
    const { onSubmit } = renderConfirm({ defaultTargetBranch: 'main' })

    fireEvent.change(screen.getByTestId('task-workbench-deliver-target-branch'), {
      target: { value: '  release/2026-11  ' }
    })
    fireEvent.click(screen.getAllByRole('radio')[1])
    fireEvent.click(screen.getByTestId('task-workbench-deliver-archive-after'))
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith({
      targetBranch: 'release/2026-11',
      integrationMode: 'local-merge',
      // §7.12 D1 defaults: merging is on, archiving is off. Closing stays off
      // here because this panel was rendered without an issue number, even
      // though `renderConfirm`'s default target branch is set.
      mergePullRequest: true,
      closeIssue: false,
      archiveAfter: true
    })
    // No drift prompt without headDrift, and no confirmedLiveHead key leaks in.
    expect(screen.queryByTestId('task-workbench-deliver-head-drift')).toBeNull()
    expect('confirmedLiveHead' in onSubmit.mock.calls[0][0]).toBe(false)
  })

  // §7.12 D1/A2/A3: the three writes are the operator's explicit consent. The
  // create-PR tick is fixed and cannot be turned off (§7.11.3 rule 7).
  it('shows the deliver scope with create-PR fixed on and merge/close ticked by default', () => {
    renderConfirm({ defaultTargetBranch: 'main', issueNumber: 412 })

    const create = screen.getByTestId('task-workbench-deliver-create-pr')
    expect(create).toHaveAttribute('data-state', 'checked')
    expect(create).toBeDisabled()
    expect(screen.getByTestId('task-workbench-deliver-merge-pr')).toHaveAttribute(
      'data-state',
      'checked'
    )
    expect(screen.getByTestId('task-workbench-deliver-close-issue')).toHaveAttribute(
      'data-state',
      'checked'
    )
    expect(screen.getByText('Close issue #412')).toBeInTheDocument()
  })

  it('does not authorize closing an issue the page does not name', () => {
    const { onSubmit } = renderConfirm({ defaultTargetBranch: 'main' })

    const close = screen.getByTestId('task-workbench-deliver-close-issue')
    expect(close).toHaveAttribute('data-state', 'unchecked')
    expect(close).toBeDisabled()
    expect(
      screen.getByText('This page names no issue, so delivery will not close one.')
    ).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).toHaveBeenCalledWith({
      targetBranch: 'main',
      integrationMode: 'pr',
      mergePullRequest: true,
      closeIssue: false,
      archiveAfter: false
    })
  })

  it('drops the merge when the operator unticks it', () => {
    const { onSubmit } = renderConfirm({ defaultTargetBranch: 'main', issueNumber: 412 })

    fireEvent.click(screen.getByTestId('task-workbench-deliver-merge-pr'))
    fireEvent.click(screen.getByTestId('task-workbench-deliver-close-issue'))
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    expect(onSubmit).toHaveBeenCalledWith({
      targetBranch: 'main',
      integrationMode: 'pr',
      mergePullRequest: false,
      closeIssue: false,
      archiveAfter: false
    })
  })

  it('keeps submit unavailable while a launch is pending in this panel', () => {
    const { onSubmit } = renderConfirm({ defaultTargetBranch: 'main', submitting: true })

    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeDisabled()
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

// Issues #244/#250: the model row is optional and catalog-gated, and the agent
// picker swaps its candidates per pick — the host renders `agentField` with
// each candidate's own model row.
describe('task-workbench deliver confirm — the optional model field', () => {
  const CODEBUDDY_FIELD = {
    agent: 'codebuddy' as const,
    state: 'ready' as const,
    source: 'quota-routing' as const,
    options: [
      { id: 'codebuddy-default', label: 'Default' },
      { id: 'custom-local:deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }
    ]
  }
  const CODEX_FIELD = {
    agent: 'codex' as const,
    state: 'ready' as const,
    source: 'quota-routing' as const,
    options: [
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' }
    ]
  }
  const AGENT_FIELD = {
    agents: ['codebuddy', 'codex'] as const,
    resolvedAgent: 'codebuddy' as const,
    modelFields: {
      codebuddy: { ...CODEBUDDY_FIELD, defaultModel: 'codebuddy-default' },
      codex: { ...CODEX_FIELD, defaultModel: 'gpt-5.6-sol' }
    }
  }

  it('renders no model input when the host offers no field', () => {
    renderConfirm({ defaultTargetBranch: 'main' })

    expect(screen.queryByTestId('task-workbench-deliver-model')).toBeNull()
  })

  it('prefills the persisted default and submits the picked launch id', () => {
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      agentField: AGENT_FIELD
    })

    const select = screen.getByTestId('task-workbench-deliver-model')
    expect(select).toHaveAttribute('data-value', 'codebuddy-default')
    // "Agent default" is always the first option, ahead of the host's ids.
    expect(screen.getByTestId('select-item-__orca_agent_default__')).toBeInTheDocument()
    expect(
      screen.getByTestId('select-item-custom-local:deepseek-v4.1-flash')
    ).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('select-item-custom-local:deepseek-v4.1-flash'))
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codebuddy',
        model: 'custom-local:deepseek-v4.1-flash',
        modelAgent: 'codebuddy'
      })
    )
  })

  it('submits an empty model for "Agent default" so the host clears the persisted default', () => {
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      agentField: AGENT_FIELD
    })

    fireEvent.click(screen.getByTestId('select-item-__orca_agent_default__'))
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ model: '' }))
  })

  it('omits the model key entirely when no field was rendered', () => {
    const { onSubmit } = renderConfirm({ defaultTargetBranch: 'main' })

    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))

    const value = onSubmit.mock.calls[0][0]
    expect(value).toBeDefined()
    expect('model' in (value ?? {})).toBe(false)
  })
})

// Issue #250: the picker lists the executing host's candidates, opens on the
// launcher's resolution, and swaps the model row per pick.
describe('task-workbench deliver confirm — the agent picker', () => {
  const AGENT_FIELD = {
    agents: ['codebuddy', 'codex', 'aider'] as const,
    resolvedAgent: 'codebuddy' as const,
    modelFields: {
      codebuddy: {
        agent: 'codebuddy' as const,
        state: 'ready' as const,
        source: 'quota-routing' as const,
        options: [
          { id: 'codebuddy-default', label: 'Default' },
          { id: 'custom-local:deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }
        ],
        defaultModel: 'codebuddy-default'
      },
      codex: {
        agent: 'codex' as const,
        state: 'ready' as const,
        source: 'quota-routing' as const,
        options: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' }],
        defaultModel: 'gpt-5.6-sol'
      }
      // `aider` has no catalog model flag, so it has no entry at all.
    }
  }

  it('lists the candidates and opens on the resolved agent', () => {
    renderConfirm({ defaultTargetBranch: 'main', agentField: AGENT_FIELD })

    expect(screen.getByTestId('task-workbench-deliver-agent')).toHaveAttribute(
      'data-value',
      'codebuddy'
    )
    expect(screen.getByTestId('select-item-codebuddy')).toBeInTheDocument()
    expect(screen.getByTestId('select-item-codex')).toBeInTheDocument()
    expect(screen.getByTestId('select-item-aider')).toBeInTheDocument()
  })

  it('swaps the model candidates and re-prefills the per-agent default on pick', () => {
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      agentField: AGENT_FIELD
    })

    expect(screen.getByTestId('task-workbench-deliver-model')).toHaveAttribute(
      'data-value',
      'codebuddy-default'
    )

    fireEvent.click(screen.getByTestId('select-item-codex'))

    expect(screen.getByTestId('task-workbench-deliver-agent')).toHaveAttribute(
      'data-value',
      'codex'
    )
    expect(screen.getByTestId('task-workbench-deliver-model')).toHaveAttribute(
      'data-value',
      'gpt-5.6-sol'
    )
    expect(screen.getByTestId('select-item-gpt-5.6-sol')).toBeInTheDocument()
    expect(
      screen.queryByTestId('select-item-custom-local:deepseek-v4.1-flash')
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'codex', model: 'gpt-5.6-sol', modelAgent: 'codex' })
    )
  })

  it('hides the model row for a picked agent that takes no model', () => {
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      agentField: AGENT_FIELD
    })

    fireEvent.click(screen.getByTestId('select-item-aider'))

    expect(screen.queryByTestId('task-workbench-deliver-model')).toBeNull()
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    const value = onSubmit.mock.calls[0][0]
    expect(value).toMatchObject({ agent: 'aider' })
    expect('model' in (value ?? {})).toBe(false)
  })

  it('renders no picker when the host offers no agents', () => {
    renderConfirm({ defaultTargetBranch: 'main' })

    expect(screen.queryByTestId('task-workbench-deliver-agent')).toBeNull()
  })
})

// Issue #289: the row's host-read states — loading offers nothing yet, error
// keeps "Agent default" plus retry, and a late async answer never overwrites
// a value the reader already picked.
describe('task-workbench deliver confirm — the model row host states', () => {
  const base = {
    agents: ['codex'] as const,
    resolvedAgent: 'codex' as const
  }

  it('keeps the model select disabled while the host read is in flight', () => {
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      agentField: {
        ...base,
        modelFields: {
          codex: { agent: 'codex' as const, state: 'loading' as const, options: [] }
        }
      }
    })

    // The mocked Select disables its items while loading, and the trigger
    // shows the loading placeholder — not a premature "Agent default".
    expect(screen.getByTestId('select-item-__orca_agent_default__')).toBeDisabled()
    expect(screen.getByText('Loading models…')).toBeInTheDocument()
    // A submit during loading omits the model key: the launcher keeps the
    // persisted default rather than clearing it on an unread answer.
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    const value = onSubmit.mock.calls[0][0]
    expect(value).toMatchObject({ agent: 'codex' })
    expect('model' in (value ?? {})).toBe(false)
  })

  it('states the read failure, offers retry and still submits "Agent default"', () => {
    const onModelRetry = vi.fn<() => void>()
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      onModelRetry,
      agentField: {
        ...base,
        modelFields: {
          codex: { agent: 'codex' as const, state: 'error' as const, options: [] }
        }
      }
    })

    expect(screen.getByTestId('task-workbench-deliver-model-error')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('task-workbench-deliver-model-retry'))
    expect(onModelRetry).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ model: '' }))
  })

  it('states why an empty ready list has no options', () => {
    renderConfirm({
      defaultTargetBranch: 'main',
      agentField: {
        ...base,
        modelFields: {
          codex: {
            agent: 'codex' as const,
            state: 'ready' as const,
            source: 'quota-routing' as const,
            options: [],
            emptyReason: 'all-disabled' as const
          }
        }
      }
    })

    expect(screen.getByTestId('task-workbench-deliver-model-empty')).toHaveTextContent(
      'All candidates for this agent are disabled.'
    )
    // "Agent default" is still the one option.
    expect(screen.getByTestId('select-item-__orca_agent_default__')).toBeInTheDocument()
  })

  it('backfills the verified default but never overwrites a manual pick', () => {
    const field = (defaultModel?: string) => ({
      ...base,
      modelFields: {
        codex: {
          agent: 'codex' as const,
          state: 'ready' as const,
          source: 'quota-routing' as const,
          options: [
            { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
            { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' }
          ],
          ...(defaultModel ? { defaultModel } : {})
        }
      }
    })
    const { rerender } = render(
      <TaskWorkbenchDeliverConfirm
        heading="acme/web-app · feat/task-431"
        defaultTargetBranch="main"
        agentField={field()}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        onClose={vi.fn()}
      />
    )

    // The async answer lands with a verified default: backfill it.
    rerender(
      <TaskWorkbenchDeliverConfirm
        heading="acme/web-app · feat/task-431"
        defaultTargetBranch="main"
        agentField={field('gpt-5.6-terra')}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByTestId('task-workbench-deliver-model')).toHaveAttribute(
      'data-value',
      'gpt-5.6-terra'
    )

    // A manual pick latches: the next async answer must not move it.
    fireEvent.click(screen.getByTestId('select-item-gpt-5.6-sol'))
    rerender(
      <TaskWorkbenchDeliverConfirm
        heading="acme/web-app · feat/task-431"
        defaultTargetBranch="main"
        agentField={field('gpt-5.6-terra')}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByTestId('task-workbench-deliver-model')).toHaveAttribute(
      'data-value',
      'gpt-5.6-sol'
    )
  })

  it('resets a picked model to "Agent default" when a refresh drops it from the options', () => {
    const field = (options: { id: string; label: string }[]) => ({
      ...base,
      modelFields: {
        codex: {
          agent: 'codex' as const,
          state: 'ready' as const,
          source: 'quota-routing' as const,
          options
        }
      }
    })
    const props = {
      heading: 'acme/web-app · feat/task-431',
      defaultTargetBranch: 'main',
      onSubmit: vi.fn(),
      onCancel: vi.fn(),
      onClose: vi.fn()
    }
    const { rerender } = render(
      <TaskWorkbenchDeliverConfirm
        {...props}
        agentField={field([
          { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
          { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' }
        ])}
      />
    )

    fireEvent.click(screen.getByTestId('select-item-gpt-5.6-sol'))
    expect(screen.getByTestId('task-workbench-deliver-model')).toHaveAttribute(
      'data-value',
      'gpt-5.6-sol'
    )

    // The `model-unavailable` refresh lands with the picked id gone: holding
    // it would render a blank Select, so the row falls back to the default.
    rerender(
      <TaskWorkbenchDeliverConfirm
        {...props}
        agentField={field([{ id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' }])}
      />
    )
    expect(screen.getByTestId('task-workbench-deliver-model')).toHaveAttribute(
      'data-value',
      '__orca_agent_default__'
    )
  })
})

describe('task-workbench deliver confirm — the attention line states, never intercepts', () => {
  it('renders no attention row when the projection has none', () => {
    renderConfirm({ defaultTargetBranch: 'main' })

    // Today `projection.attention` is always empty (§7.11.6), so the absence is
    // the assertion: not an empty box, not a "no warnings" claim.
    expect(screen.queryByTestId('task-workbench-deliver-confirm-attention')).toBeNull()
    // And it changes nothing about the action: submit stays available.
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeEnabled()
  })

  it('states each notice when one exists, without disabling the submit', () => {
    const onCancel = vi.fn<() => void>()
    render(
      <TaskWorkbenchDeliverConfirm
        heading="acme/web-app · feat/task-431"
        defaultTargetBranch="main"
        attention={[
          {
            key: 'auto.components.TaskWorkbenchDeliver.attention',
            fallback:
              'Uncommitted or unpushed work is handed to the delivery agent; nothing is stashed or deleted.'
          }
        ]}
        onSubmit={vi.fn<() => void>()}
        onCancel={onCancel}
        onClose={onCancel}
      />
    )

    expect(screen.getByTestId('task-workbench-deliver-confirm-attention')).toHaveTextContent(
      'Uncommitted or unpushed work is handed to the delivery agent; nothing is stashed or deleted.'
    )
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeEnabled()
  })
})

describe('task-workbench deliver confirm — HEAD drift confirmation (issue #381)', () => {
  it('requires explicit confirmation before submitting when HEAD drifted and resets if HEAD moves again', () => {
    const onSubmit = vi.fn()
    const onCancel = vi.fn()
    const { rerender } = render(
      <TaskWorkbenchDeliverConfirm
        heading="acme/web-app · feat/task-381"
        defaultTargetBranch="main"
        headDrift={{
          reviewedHead: 'aaaa111122223333444455556666777788889999',
          liveHead: 'bbbb222233334444555566667777888899990000'
        }}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onClose={onCancel}
      />
    )

    const driftBox = screen.getByTestId('task-workbench-deliver-head-drift')
    expect(driftBox).toHaveTextContent('aaaa1111')
    expect(driftBox).toHaveTextContent('bbbb2222')
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeDisabled()

    fireEvent.click(screen.getByTestId('task-workbench-deliver-head-drift-confirm'))
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeEnabled()

    // If HEAD moves again while the confirmation is open, confirmation resets.
    rerender(
      <TaskWorkbenchDeliverConfirm
        heading="acme/web-app · feat/task-381"
        defaultTargetBranch="main"
        headDrift={{
          reviewedHead: 'aaaa111122223333444455556666777788889999',
          liveHead: 'cccc333344445555666677778888999900001111'
        }}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onClose={onCancel}
      />
    )
    expect(screen.getByTestId('task-workbench-deliver-head-drift')).toHaveTextContent('cccc3333')
    expect(screen.getByTestId('task-workbench-deliver-submit')).toBeDisabled()

    fireEvent.click(screen.getByTestId('task-workbench-deliver-head-drift-confirm'))
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        confirmedLiveHead: 'cccc333344445555666677778888999900001111'
      })
    )
  })

  it('scopes the drift checkbox, label and description to each open panel', () => {
    const firstOnSubmit = vi.fn()
    render(
      <>
        <TaskWorkbenchDeliverConfirm
          heading="acme/web-app · feat/task-381"
          defaultTargetBranch="main"
          headDrift={{
            reviewedHead: 'aaaa111122223333444455556666777788889999',
            liveHead: 'bbbb222233334444555566667777888899990000'
          }}
          onSubmit={firstOnSubmit}
          onCancel={vi.fn()}
          onClose={vi.fn()}
        />
        <TaskWorkbenchDeliverConfirm
          heading="acme/web-app · feat/task-382"
          defaultTargetBranch="main"
          headDrift={{
            reviewedHead: 'dddd444455556666777788889999000011112222',
            liveHead: 'eeee555566667777888899990000111122223333'
          }}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          onClose={vi.fn()}
        />
      </>
    )

    const panels = screen.getAllByTestId('task-workbench-deliver-confirm')
    const driftBoxes = screen.getAllByTestId('task-workbench-deliver-head-drift')
    const checkboxes = driftBoxes.map((box) =>
      within(box).getByTestId('task-workbench-deliver-head-drift-confirm')
    )
    const labels = driftBoxes.map((box) => box.querySelector('label')!)

    // Each panel's description target is its own label.
    expect(checkboxes[0].getAttribute('aria-labelledby')).toBe(labels[0].id)
    expect(checkboxes[1].getAttribute('aria-labelledby')).toBe(labels[1].id)
    expect(labels[0].id).not.toBe(labels[1].id)

    // Clicking the second label toggles only the second panel's checkbox.
    fireEvent.click(labels[1])
    expect(checkboxes[0]).toHaveAttribute('data-state', 'unchecked')
    expect(checkboxes[1]).toHaveAttribute('data-state', 'checked')
    expect(within(panels[0]).getByTestId('task-workbench-deliver-submit')).toBeDisabled()
    expect(within(panels[1]).getByTestId('task-workbench-deliver-submit')).toBeEnabled()

    fireEvent.click(within(panels[0]).getByTestId('task-workbench-deliver-submit'))
    expect(firstOnSubmit).not.toHaveBeenCalled()
  })
})

// Issue #728: the dirty-tree tick exists only when the host's read found
// uncommitted paths, defaults off, and its consent is bound to the exact
// dirtyTree object — a reopen or target switch must not inherit it.
describe('task-workbench deliver confirm — the dirty-tree commit tick (issue #728)', () => {
  const DIRTY = { modified: 3, untracked: 1, complete: true }

  it('offers no tick and no commitAuthorized key without a dirty read', () => {
    const { onSubmit } = renderConfirm({ defaultTargetBranch: 'main' })

    expect(screen.queryByTestId('task-workbench-deliver-commit-uncommitted')).toBeNull()
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    const value = onSubmit.mock.calls[0][0]
    expect('commitAuthorized' in (value ?? {})).toBe(false)
  })

  it('defaults the tick off on a dirty tree and submits commitAuthorized false', () => {
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      dirtyTree: DIRTY
    })

    const tick = screen.getByTestId('task-workbench-deliver-commit-uncommitted')
    expect(tick).toHaveAttribute('data-state', 'unchecked')

    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ commitAuthorized: false }))
  })

  it('submits commitAuthorized true only after the operator ticks it', () => {
    const { onSubmit } = renderConfirm({
      defaultTargetBranch: 'main',
      dirtyTree: DIRTY
    })

    fireEvent.click(screen.getByTestId('task-workbench-deliver-commit-uncommitted'))
    expect(screen.getByTestId('task-workbench-deliver-commit-uncommitted')).toHaveAttribute(
      'data-state',
      'checked'
    )
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ commitAuthorized: true }))
  })

  it('resets the tick when the dirtyTree object changes (reopen / target switch)', () => {
    const onSubmit = vi.fn()
    const props = {
      heading: 'acme/web-app · feat/task-431',
      defaultTargetBranch: 'main',
      onSubmit,
      onCancel: vi.fn(),
      onClose: vi.fn()
    }
    const { rerender } = render(
      <TaskWorkbenchDeliverConfirm {...props} dirtyTree={DIRTY} />
    )
    fireEvent.click(screen.getByTestId('task-workbench-deliver-commit-uncommitted'))
    expect(screen.getByTestId('task-workbench-deliver-commit-uncommitted')).toHaveAttribute(
      'data-state',
      'checked'
    )

    // A fresh read hands the panel a new object: the earlier consent must
    // not carry over to it.
    rerender(
      <TaskWorkbenchDeliverConfirm {...props} dirtyTree={{ modified: 1, untracked: 0, complete: true }} />
    )
    expect(screen.getByTestId('task-workbench-deliver-commit-uncommitted')).toHaveAttribute(
      'data-state',
      'unchecked'
    )
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ commitAuthorized: false }))
  })

  it('drops the commitAuthorized key when the dirty read goes away', () => {
    const onSubmit = vi.fn()
    const props = {
      heading: 'acme/web-app · feat/task-431',
      defaultTargetBranch: 'main',
      onSubmit,
      onCancel: vi.fn(),
      onClose: vi.fn()
    }
    const { rerender } = render(<TaskWorkbenchDeliverConfirm {...props} dirtyTree={DIRTY} />)
    fireEvent.click(screen.getByTestId('task-workbench-deliver-commit-uncommitted'))

    rerender(<TaskWorkbenchDeliverConfirm {...props} />)
    expect(screen.queryByTestId('task-workbench-deliver-commit-uncommitted')).toBeNull()
    fireEvent.click(screen.getByTestId('task-workbench-deliver-submit'))
    const value = onSubmit.mock.calls[0][0]
    expect('commitAuthorized' in (value ?? {})).toBe(false)
  })

  it('interpolates the dirty-tree counts into the attention notice', () => {
    renderConfirm({
      defaultTargetBranch: 'main',
      attention: [
        {
          key: 'auto.components.TaskWorkbenchDeliver.dirtyWorktree',
          fallback:
            'This workspace has uncommitted changes: {{value0}} modified, {{value1}} untracked.',
          values: { value0: '3', value1: '1' }
        }
      ]
    })

    expect(screen.getByTestId('task-workbench-deliver-confirm-attention')).toHaveTextContent(
      'This workspace has uncommitted changes: 3 modified, 1 untracked.'
    )
  })
})

describe('task-workbench deliver confirm — dismissal', () => {
  it('closes on close, cancel and Escape', () => {
    const { onClose, onCancel } = renderConfirm({ defaultTargetBranch: 'main' })

    fireEvent.click(screen.getByTestId('task-workbench-deliver-close'))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('task-workbench-deliver-cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
