// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RoutingDecisionSnapshot } from '../../../../shared/agent-quota-routing-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { AGENT_CATALOG, AgentIcon } from '@/lib/agent-catalog'
import { AGENT_FAVICON_ASSETS } from '@/lib/agent-favicon-assets'
import AgentCombobox from './AgentCombobox'

afterEach(async () => {
  cleanup()
  // Drain Radix FocusScope unmount timers so focus restoration doesn't dismiss the next test's popover.
  await new Promise((resolve) => setTimeout(resolve, 0))
  Reflect.deleteProperty(window, 'api')
})

function makeDecision(
  rankedCandidates: RoutingDecisionSnapshot['rankedCandidates'],
  selectedCandidateId: string | null = rankedCandidates[0]?.candidateId ?? null
): RoutingDecisionSnapshot {
  return {
    schemaVersion: 1,
    decisionId: 'dec_test',
    decidedAt: 1_800_000_000_000,
    mode: 'advisory',
    taskTier: 'standard',
    requiredCapabilities: [],
    selectedCandidateId,
    rankedCandidates,
    poolSnapshots: {}
  }
}

const devinCandidate: RoutingDecisionSnapshot['rankedCandidates'][number] = {
  candidateId: 'devin:sub',
  agent: 'devin',
  profile: 'default',
  modelId: 'deepseek-v4.1-flash',
  poolId: 'devin_sub',
  eligible: true,
  skipReasons: [],
  breakdown: null,
  summary: 'subscription · 67% left · 0/3 active'
}

const recommendationForDevin = makeDecision([devinCandidate])

describe('AgentCombobox', () => {
  it('sets the closed trigger selection as the default agent', () => {
    const onSetDefault = vi.fn()
    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="codex"
        onValueChange={vi.fn()}
        defaultAgent="claude"
        onSetDefault={onSetDefault}
      />
    )

    const trigger = screen.getByRole('combobox')
    fireEvent.contextMenu(trigger)

    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as default' }))
    expect(onSetDefault).toHaveBeenCalledWith('codex')
  })

  it('maps the closed Blank Terminal selection to the blank default preference', () => {
    const onSetDefault = vi.fn()
    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value={null}
        onValueChange={vi.fn()}
        defaultAgent="codex"
        onSetDefault={onSetDefault}
      />
    )

    fireEvent.contextMenu(screen.getByRole('combobox'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as default' }))

    expect(onSetDefault).toHaveBeenCalledWith('blank')
  })

  it('does not offer a default action for an Agent-only empty state', () => {
    const onSetDefault = vi.fn()
    render(
      <AgentCombobox
        agents={[]}
        value={null}
        onValueChange={vi.fn()}
        allowBlankTerminal={false}
        emptyLabel="Select an Agent"
        onSetDefault={onSetDefault}
      />
    )

    fireEvent.contextMenu(screen.getByRole('combobox'))

    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(onSetDefault).not.toHaveBeenCalled()
  })

  it('marks the closed trigger when its selection is already the default', () => {
    const onSetDefault = vi.fn()
    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="codex"
        onValueChange={vi.fn()}
        defaultAgent="codex"
        onSetDefault={onSetDefault}
      />
    )

    fireEvent.contextMenu(screen.getByRole('combobox'))
    const menuItem = screen.getByRole('menuitem', { name: 'Current default' })

    expect(menuItem.hasAttribute('data-disabled')).toBe(true)
    fireEvent.click(menuItem)
    expect(onSetDefault).not.toHaveBeenCalled()
  })

  it('keeps the expanded agent-row default action available', () => {
    const onSetDefault = vi.fn()
    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="codex"
        onValueChange={vi.fn()}
        defaultAgent="codex"
        onSetDefault={onSetDefault}
      />
    )

    fireEvent.click(screen.getByRole('combobox'))
    fireEvent.contextMenu(screen.getByRole('option', { name: 'Claude' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as default' }))

    expect(onSetDefault).toHaveBeenCalledWith('claude')
  })

  it('keeps enough trigger width for GitHub Copilot when callers pass min-w-0', () => {
    const markup = renderToStaticMarkup(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="copilot"
        onValueChange={vi.fn()}
        triggerClassName="h-9 w-full min-w-0"
      />
    )

    expect(markup).toContain('GitHub Copilot')
    expect(markup).toContain('!min-w-[260px]')
    expect(markup).toContain('flex-1')
  })

  it('centers the selected agent mark and label inside a full-width form trigger', () => {
    const markup = renderToStaticMarkup(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="codex"
        onValueChange={vi.fn()}
        allowNarrowTrigger
        triggerClassName="h-9 w-full min-w-0"
      />
    )

    expect(markup).toContain('Codex')
    expect(markup).not.toContain('!min-w-[260px]')
    expect(markup).toContain('min-w-0 w-full')
    expect(markup).toContain('leading-none')
    expect(markup).toContain('size-3.5 shrink-0')
    expect(markup).not.toContain('translate-y')
    // Why: React HTML-escapes `[`/`&` in class strings during static markup.
    expect(markup).toContain('size-3.5!')
  })

  it('uses the same centered 14px layout for every agent mark', () => {
    for (const agent of AGENT_CATALOG) {
      const markup = renderToStaticMarkup(
        <AgentCombobox
          agents={AGENT_CATALOG}
          value={agent.id}
          onValueChange={vi.fn()}
          allowNarrowTrigger
        />
      )

      expect(markup).toContain(agent.label)
      expect(markup).toContain('size-3.5 shrink-0')
      expect(markup).not.toContain('translate-y')
      expect(markup).toContain('width="14"')
      expect(markup).toContain('height="14"')
    }
  })

  it('supports an Agent-only empty state without presenting a blank terminal', () => {
    const markup = renderToStaticMarkup(
      <AgentCombobox
        agents={[]}
        value={null}
        onValueChange={vi.fn()}
        allowBlankTerminal={false}
        emptyLabel="Select an Agent"
      />
    )

    expect(markup).toContain('Select an Agent')
    expect(markup).not.toContain('Blank Terminal')
  })

  it('uses the bundled OpenClaude favicon crop instead of Claude or GitHub artwork', () => {
    const markup = renderToStaticMarkup(<AgentIcon agent="openclaude" />)

    expect(markup).toContain('/resources/openclaude-logo.png')
    expect(markup).toContain('<img')
    expect(markup).not.toContain('https://github.com/Gitlawb.png')
    expect(markup).not.toContain('<svg')
  })

  it('uses the official OpenCode SVG mark instead of a remote favicon', () => {
    const markup = renderToStaticMarkup(<AgentIcon agent="opencode" />)

    expect(markup).toContain('<svg')
    expect(markup).toContain('viewBox="0 0 512 512"')
    expect(markup).not.toContain('/resources/opencode.webp')
    expect(markup).not.toContain('https://www.google.com/s2/favicons')
    expect(markup).not.toContain('<img')
  })

  it('renders bundled favicons for favicon-domain agents instead of the remote Google service', () => {
    // Why: previously loaded from Google's favicon service (#8451). Iterate the
    // full asset map so missing files/key mismatches fail the test.
    for (const agent of Object.keys(AGENT_FAVICON_ASSETS) as TuiAgent[]) {
      const markup = renderToStaticMarkup(<AgentIcon agent={agent} />)
      expect(markup).toContain(`/shared/agent-icons/${agent}.png`)
      expect(markup).not.toContain('https://www.google.com/s2/favicons')
    }
  })

  it('makes a recommended row name and apply the top candidate model, for click and keyboard', async () => {
    // Why: topCandidate is the agent's second-ranked candidate; byAgent's first entry is full.
    const decision = makeDecision(
      [
        {
          candidateId: 'devin:proxy',
          agent: 'devin',
          profile: 'proxy',
          modelId: 'glm-5',
          poolId: 'devin_proxy',
          eligible: false,
          skipReasons: ['pool_concurrency_full'],
          breakdown: null,
          summary: 'subscription · 0% left · 3/3 active'
        },
        devinCandidate
      ],
      'devin:sub'
    )
    const reserveLaunch = vi.fn(async () => {})
    Object.assign(window, {
      api: {
        quotaRouting: {
          recommend: vi.fn(async () => decision),
          reserveLaunch
        }
      }
    })

    const onValueChange = vi.fn()
    const onRecommendedSelect = vi.fn()
    const onValueSelected = vi.fn()
    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="claude"
        onValueChange={onValueChange}
        onRecommendedSelect={onRecommendedSelect}
        onValueSelected={onValueSelected}
      />
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })
    expect(screen.queryByTestId('agent-combobox-recommendation-banner')).toBeNull()
    const recommendedRow = screen.getByRole('option', { name: /^Devin/ })
    expect(
      recommendedRow.querySelector('[data-testid="agent-combobox-recommended-badge"]')
    ).not.toBeNull()
    expect(recommendedRow.querySelector('.opacity-60')).toBeNull()
    expect(screen.getByTestId('agent-combobox-recommended-model').textContent).toBe(
      'deepseek-v4.1-flash'
    )
    // Why: recommended rows use a two-line layout — name + badge on line one,
    // model + summary indented under the name on line two.
    expect(recommendedRow.querySelector('.flex-col')).not.toBeNull()
    const secondLine = recommendedRow.querySelector('.pl-5')
    expect(secondLine?.textContent).toContain('deepseek-v4.1-flash')
    expect(secondLine?.textContent).toContain('subscription · 67% left · 0/3 active')
    expect(secondLine?.className).toContain('truncate')
    const badge = recommendedRow.querySelector('[data-testid="agent-combobox-recommended-badge"]')
    expect(badge?.parentElement?.textContent).toContain('Devin')
    const plainRow = screen.getByRole('option', { name: 'Codex Ark' })
    expect(plainRow.querySelector('.flex-col')).toBeNull()
    expect(plainRow.querySelector('.pl-5')).toBeNull()
    expect(recommendedRow.getAttribute('title')).toContain('devin:sub (devin_sub)')
    expect(recommendedRow.getAttribute('title')).not.toContain('devin_proxy')
    expect(screen.getByRole('option', { name: 'Codex Ark' }).getAttribute('title')).toBeNull()

    fireEvent.click(recommendedRow)
    expect(onValueChange).toHaveBeenCalledTimes(1)
    expect(onValueChange).toHaveBeenCalledWith('devin')
    expect(onRecommendedSelect).toHaveBeenCalledTimes(1)
    expect(onRecommendedSelect).toHaveBeenCalledWith('devin', 'deepseek-v4.1-flash')
    expect(onValueChange.mock.invocationCallOrder[0]).toBeLessThan(
      onRecommendedSelect.mock.invocationCallOrder[0]
    )
    expect(reserveLaunch).toHaveBeenCalledTimes(1)
    expect(reserveLaunch).toHaveBeenCalledWith('devin_sub')

    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })
    // Why: Enter on the search input selects the highlighted row; value was already Devin here.
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('Search agents...'), {
        target: { value: 'devin' }
      })
      fireEvent.keyDown(screen.getByPlaceholderText('Search agents...'), { key: 'Enter' })
    })
    expect(onRecommendedSelect).toHaveBeenCalledTimes(2)
    expect(onRecommendedSelect).toHaveBeenLastCalledWith('devin', 'deepseek-v4.1-flash')
    expect(onValueChange).toHaveBeenCalledTimes(2)
    expect(onValueChange.mock.invocationCallOrder[1]).toBeLessThan(
      onRecommendedSelect.mock.invocationCallOrder[1]
    )
  })

  it('sends default instead of the codex profile alias and names no model when the candidate has no modelId', async () => {
    const decision = makeDecision([
      {
        candidateId: 'codex:deep',
        agent: 'codex',
        profile: 'deep',
        poolId: 'codex_code_plan',
        eligible: true,
        skipReasons: [],
        breakdown: null,
        summary: 'subscription · 80% left · 0/3 active'
      }
    ])
    Object.assign(window, {
      api: {
        quotaRouting: {
          recommend: vi.fn(async () => decision),
          reserveLaunch: vi.fn(async () => {})
        }
      }
    })

    const onValueChange = vi.fn()
    const onRecommendedSelect = vi.fn()
    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="claude"
        onValueChange={onValueChange}
        onRecommendedSelect={onRecommendedSelect}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })
    const row = screen.getByRole('option', { name: /Codex (Recommended|subscription)/ })
    expect(row.querySelector('[data-testid="agent-combobox-recommended-badge"]')).not.toBeNull()
    expect(screen.queryByTestId('agent-combobox-recommended-model')).toBeNull()

    fireEvent.click(row)
    expect(onRecommendedSelect).toHaveBeenCalledWith('codex', 'default')
    expect(onValueChange).toHaveBeenCalledWith('codex')
  })

  it('keeps a consumer without onRecommendedSelect neutral: badge only, click selects the agent', async () => {
    const reserveLaunch = vi.fn(async () => {})
    Object.assign(window, {
      api: {
        quotaRouting: {
          recommend: vi.fn(async () => recommendationForDevin),
          reserveLaunch
        }
      }
    })

    const onValueChange = vi.fn()
    render(<AgentCombobox agents={AGENT_CATALOG} value="claude" onValueChange={onValueChange} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })
    const row = screen.getByRole('option', { name: /^Devin/ })
    expect(row.querySelector('[data-testid="agent-combobox-recommended-badge"]')).not.toBeNull()
    expect(screen.queryByTestId('agent-combobox-recommended-model')).toBeNull()

    fireEvent.click(row)
    expect(onValueChange).toHaveBeenCalledTimes(1)
    expect(onValueChange).toHaveBeenCalledWith('devin')
    expect(reserveLaunch).toHaveBeenCalledWith('devin_sub')
  })

  it('keeps cooldown and plain rows on the single-line layout', async () => {
    const decision = makeDecision([
      devinCandidate,
      {
        candidateId: 'codex:main',
        agent: 'codex',
        profile: 'main',
        poolId: 'codex_pool',
        eligible: false,
        skipReasons: ['pool_cooldown'],
        breakdown: null,
        summary: 'subscription · cooling down · 12m left'
      }
    ])
    Object.assign(window, {
      api: {
        quotaRouting: {
          recommend: vi.fn(async () => decision),
          reserveLaunch: vi.fn(async () => {})
        }
      }
    })

    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="claude"
        onValueChange={vi.fn()}
        onRecommendedSelect={vi.fn()}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })

    const cooldownRow = screen
      .getAllByRole('option')
      .find((row) => row.querySelector('[data-testid="agent-combobox-pool-warning"]'))
    expect(cooldownRow).toBeDefined()
    expect(cooldownRow!.querySelector('.flex-col')).toBeNull()
    expect(cooldownRow!.querySelector('.pl-5')).toBeNull()

    const recommendedRow = screen.getByRole('option', { name: /^Devin/ })
    expect(recommendedRow.querySelector('.flex-col')).not.toBeNull()
    expect(recommendedRow.querySelector('.pl-5')).not.toBeNull()
  })

  it('is a plain row until the recommendation snapshot arrives', async () => {
    let resolveRecommend: ((snapshot: RoutingDecisionSnapshot) => void) | undefined
    Object.assign(window, {
      api: {
        quotaRouting: {
          recommend: vi.fn(
            () =>
              new Promise<RoutingDecisionSnapshot>((resolve) => {
                resolveRecommend = resolve
              })
          ),
          reserveLaunch: vi.fn(async () => {})
        }
      }
    })

    const onValueChange = vi.fn()
    const onRecommendedSelect = vi.fn()
    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="claude"
        onValueChange={onValueChange}
        onRecommendedSelect={onRecommendedSelect}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })
    fireEvent.click(screen.getByRole('option', { name: /^Devin/ }))
    expect(onValueChange).toHaveBeenCalledWith('devin')
    expect(onRecommendedSelect).not.toHaveBeenCalled()
    expect(screen.queryByTestId('agent-combobox-recommended-badge')).toBeNull()

    // Why: closing cancels the in-flight request; reopen to resolve a fresh snapshot.
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })
    expect(screen.queryByTestId('agent-combobox-recommended-badge')).toBeNull()
    await act(async () => {
      resolveRecommend!(recommendationForDevin)
    })
    expect(screen.queryByTestId('agent-combobox-recommended-badge')).not.toBeNull()
    fireEvent.click(screen.getByRole('option', { name: /^Devin/ }))
    expect(onRecommendedSelect).toHaveBeenCalledWith('devin', 'deepseek-v4.1-flash')
  })

  it('drops the recommended row when a query filters it out and keeps it in filter order', async () => {
    Object.assign(window, {
      api: {
        quotaRouting: {
          recommend: vi.fn(async () => recommendationForDevin),
          reserveLaunch: vi.fn(async () => {})
        }
      }
    })

    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="claude"
        onValueChange={vi.fn()}
        onRecommendedSelect={vi.fn()}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })
    const input = screen.getByPlaceholderText('Search agents...')
    await act(async () => {
      fireEvent.change(input, { target: { value: 'codex' } })
    })
    expect(screen.queryByTestId('agent-combobox-recommended-badge')).toBeNull()

    await act(async () => {
      fireEvent.change(input, { target: { value: 'devin' } })
    })
    expect(screen.getAllByRole('option')[0].textContent).toContain('Recommended')

    await act(async () => {
      fireEvent.change(input, { target: { value: 'de' } })
    })
    const labels = screen.getAllByRole('option').map((row) => row.textContent)
    const recommendedIndex = labels.findIndex((label) => label?.includes('Recommended'))
    expect(recommendedIndex).toBe(labels.findIndex((label) => label?.startsWith('Devin')))
    expect(recommendedIndex).toBeGreaterThan(-1)
  })
})

describe('AgentCombobox taskTier', () => {
  it('passes the task tier through to the quota-routing recommendation', async () => {
    const recommend = vi.fn(async () => recommendationForDevin)
    Object.assign(window, {
      api: {
        quotaRouting: {
          recommend,
          reserveLaunch: vi.fn(async () => {})
        }
      }
    })

    render(
      <AgentCombobox
        agents={AGENT_CATALOG}
        value="claude"
        onValueChange={vi.fn()}
        taskTier="heavy"
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox'))
    })

    expect(recommend).toHaveBeenCalledWith({ taskTier: 'heavy', mode: 'advisory' })
  })
})
