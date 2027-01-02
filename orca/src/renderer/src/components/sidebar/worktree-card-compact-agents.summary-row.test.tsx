/**
 * The collapsed compact agent summary row's layout contract (issue #828):
 * flat 24px row, no resting pill border, ≤3 priority-ordered agent icons with
 * a +N remainder, and a waiting-first emphasized label that survives 240px.
 *
 * The `agent-catalog` mock renders each icon's agent type so tests can assert
 * cluster order; the real module imports resource assets a sparse checkout
 * cannot resolve (same reason as the no-evidence pill test).
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { DashboardAgentRow as DashboardAgentRowData } from '@/components/dashboard/useDashboardData'
import { CompactAgentSummaryButton } from './worktree-card-compact-agents'

vi.mock('@/lib/agent-catalog', () => ({
  AgentIcon: ({ agent }: { agent: string }) => createElement('i', { 'data-icon': agent }),
  agentTypeToIconAgent: (agentType: string) => agentType
}))

function agentRow(
  state: DashboardAgentRowData['state'],
  paneKey: string,
  agentType = 'codex'
): DashboardAgentRowData {
  return {
    paneKey,
    state,
    agentType,
    startedAt: 0,
    tab: {
      id: 'tab-1',
      ptyId: null,
      worktreeId: 'wt-1',
      title: 'demo-repo',
      customTitle: null,
      color: null,
      sortOrder: 0,
      createdAt: 1
    },
    entry: {
      state: 'working',
      prompt: 'Codex',
      updatedAt: 1,
      stateStartedAt: 1,
      stateHistory: [],
      paneKey,
      agentType
    }
  }
}

function renderSummary(
  agents: DashboardAgentRowData[],
  now?: number
): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(CompactAgentSummaryButton, {
        agents,
        subjectLabel: `${agents.length} agents`,
        expanded: false,
        onToggle: () => {},
        now
      })
    )
  )
}

describe('compact agent summary row', () => {
  it('renders every agent icon without a remainder for two agents', () => {
    const markup = renderSummary([
      agentRow('working', 'tab-1:a', 'codex'),
      agentRow('done', 'tab-1:b', 'claude')
    ])

    expect([...markup.matchAll(/data-icon=/g)]).toHaveLength(2)
    expect(markup).not.toContain('>+')
  })

  it('caps the icon cluster at three and counts the remainder', () => {
    const markup = renderSummary([
      agentRow('working', 'tab-1:a', 'codex'),
      agentRow('working', 'tab-1:b', 'claude'),
      agentRow('working', 'tab-1:c', 'gemini'),
      agentRow('done', 'tab-1:d', 'cursor'),
      agentRow('idle', 'tab-1:e', 'opencode')
    ])

    expect([...markup.matchAll(/data-icon=/g)]).toHaveLength(3)
    expect(markup).toContain('>+2<')
  })

  it('orders waiting agents into the visible icon cluster ahead of working ones', () => {
    const markup = renderSummary([
      agentRow('working', 'tab-1:a', 'claude'),
      agentRow('working', 'tab-1:b', 'gemini'),
      agentRow('working', 'tab-1:c', 'cursor'),
      agentRow('waiting', 'tab-1:d', 'codex'),
      agentRow('done', 'tab-1:e', 'opencode')
    ])

    const codexIndex = markup.indexOf('data-icon="codex"')
    const claudeIndex = markup.indexOf('data-icon="claude"')
    expect(codexIndex).toBeGreaterThanOrEqual(0)
    expect(codexIndex).toBeLessThan(claudeIndex)
    // The waiting agent is inside the top-3 slice even though it was listed last.
    expect(markup).toContain('data-icon="codex"')
    expect(markup).not.toContain('data-icon="opencode"')
  })

  it('leads with an emphasized waiting count when the top group waits', () => {
    const markup = renderSummary([
      agentRow('waiting', 'tab-1:a', 'codex'),
      agentRow('working', 'tab-1:b', 'claude')
    ])

    expect(markup).toContain('>1 waiting<')
    expect(markup).toContain('text-status-warning')
  })

  it('appends the session time for a single agent under the compact style', () => {
    const now = 1_000_000_000_000
    const single = agentRow('working', 'tab-1:a', 'codex')
    single.startedAt = now - 5 * 60_000
    single.entry.stateStartedAt = now - 5 * 60_000

    const markup = renderSummary([single], now)
    expect(markup).toContain('>5m<')

    // Multi-session rows keep the icon cluster instead of a session time.
    const multi = renderSummary(
      [single, agentRow('done', 'tab-1:b', 'claude')],
      now
    )
    expect(multi).not.toContain('>5m<')
  })

  it('drops the resting pill surface and border from the collapsed row', () => {
    const markup = renderSummary([agentRow('working', 'tab-1:a', 'codex')])

    expect(markup).toContain('compact-agent-summary-button')
    // The retired pill chrome was `border border-worktree-sidebar-border/70
    // bg-worktree-sidebar-accent/35` on the button itself; per-icon circle
    // borders are part of the cluster and stay.
    const buttonTag = markup.slice(markup.indexOf('<button'), markup.indexOf('>', markup.indexOf('<button')))
    expect(buttonTag).not.toMatch(/\bborder\b/)
    expect(buttonTag).not.toContain('bg-worktree-sidebar-accent/35')
  })
})
