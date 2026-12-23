// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageDailyTrendChart } from './UsageDailyTrendChart'
import type {
  UsageOverviewDailyPoint,
  UsageProviderId,
  UsageProviderOverview
} from './usage-overview-types'

afterEach(cleanup)

const ZERO_TOKENS: Record<UsageProviderId, number> = {
  claude: 0,
  codex: 0,
  opencode: 0,
  muse: 0,
  pi: 0,
  antigravity: 0,
  devin: 0,
  codebuddy: 0,
  trae: 0
}

function provider(id: UsageProviderId, label: string): UsageProviderOverview {
  return {
    id,
    label,
    status: 'available',
    enabled: true,
    isScanning: false,
    hasData: true,
    lastScanCompletedAt: 1,
    lastScanError: null,
    sessions: 1,
    activityLabel: 'turns',
    activityCount: 1,
    totalTokens: 0,
    newInputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
    reasoningTokens: 0,
    estimatedCostUsd: null,
    hasPartialCost: false,
    costSource: null,
    topModel: null,
    topProject: null,
    activeDays: 1
  }
}

function day(
  dayKey: string,
  tokensByProvider: Partial<Record<UsageProviderId, number>>
): UsageOverviewDailyPoint {
  const merged = { ...ZERO_TOKENS, ...tokensByProvider }
  return {
    day: dayKey,
    totalTokens: Object.values(merged).reduce((sum, value) => sum + value, 0),
    tokensByProvider: merged,
    intensity: 2
  }
}

/** Tick labels as rendered, with the left offset the chart positions each one at. */
function ticks(container: HTMLElement): { text: string; left: number }[] {
  return [...container.querySelectorAll<HTMLElement>('.whitespace-nowrap')].map((tick) => ({
    text: tick.textContent ?? '',
    left: Number.parseFloat(tick.style.left)
  }))
}

/** Smallest distance between neighbouring ticks, in percent of the plot width. */
function smallestTickGap(rendered: { left: number }[]): number {
  return rendered.reduce(
    (gap, tick, index) => (index === 0 ? gap : Math.min(gap, tick.left - rendered[index - 1].left)),
    Number.POSITIVE_INFINITY
  )
}

/** Bars carry an inline height; legend chips and rows carry the same class without one. */
function barsWithClass(container: HTMLElement, className: string): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(`.${className}`)].filter(
    (element) => element.style.height !== ''
  )
}

describe('UsageDailyTrendChart', () => {
  it('stacks each day to its own total, scaled against the window maximum', () => {
    const { container } = render(
      <UsageDailyTrendChart
        days={[day('2026-01-01', { codex: 60, pi: 40 }), day('2026-01-02', { codex: 200 })]}
        providers={[provider('codex', 'Codex'), provider('pi', 'pi')]}
      />
    )

    // 2026-01-02 carries the maximum, so it fills the plot; 01-01 is half its height.
    const [firstBar] = container.querySelectorAll<HTMLElement>('.rounded-t-sm')
    expect(firstBar.style.height).toBe('50%')
    // Inside that bar the two providers split 40/60, not 40/100 of the maximum.
    expect(barsWithClass(container, 'bg-usage-pi')[0].style.height).toBe('40%')
    expect(barsWithClass(container, 'bg-usage-codex').map((bar) => bar.style.height)).toEqual([
      '60%',
      '100%'
    ])
  })

  it('states the window and total in one label, with a readable 90d axis', () => {
    const days = Array.from({ length: 90 }, (_, index) =>
      day(new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10), { codex: index + 1 })
    )
    const { container } = render(
      <UsageDailyTrendChart days={days} providers={[provider('codex', 'Codex')]} />
    )

    // Hover/pin is the only path to the per-day numbers, so the chart states span + total.
    expect(screen.getByRole('group', { name: /4\.1k tokens/ })).toBeInTheDocument()
    const rendered = ticks(container)
    // One per ~12 days, each a full MM-DD: never one per bar (90), never none.
    expect(rendered).toHaveLength(8)
    expect(rendered.every((tick) => /^\d{2}-\d{2}$/.test(tick.text))).toBe(true)
    expect(smallestTickGap(rendered)).toBeGreaterThan(8)
  })

  it('leaves the newest tick clear of its neighbour on the 30d default window', () => {
    const days = Array.from({ length: 30 }, (_, index) =>
      day(new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10), { codex: index + 1 })
    )
    const { container } = render(
      <UsageDailyTrendChart days={days} providers={[provider('codex', 'Codex')]} />
    )

    // A tick forced onto day 29 would sit one day (3.3% of the plot) from day 28
    // and draw the two labels on top of each other.
    const rendered = ticks(container)
    expect(rendered).toHaveLength(8)
    expect(smallestTickGap(rendered)).toBeGreaterThan(8)
  })

  it('pins a clicked day with its date and tokens until clicked again', () => {
    render(
      <UsageDailyTrendChart
        days={[day('2026-01-01', { codex: 60_000 }), day('2026-01-02', { codex: 200_000 })]}
        providers={[provider('codex', 'Codex')]}
      />
    )

    const first = screen.getByRole('button', { name: /Jan 1 · 60\.0k tokens/ })
    expect(first).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(first)
    expect(first).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('pinned-day')).toHaveTextContent('Jan 1 · 60.0k tokens')

    fireEvent.click(first)
    expect(first).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('pinned-day')).toBeNull()
  })

  it('drops the pin when the day window changes', () => {
    const providers = [provider('codex', 'Codex')]
    const { rerender } = render(
      <UsageDailyTrendChart
        days={[day('2026-01-01', { codex: 60_000 }), day('2026-01-02', { codex: 200_000 })]}
        providers={providers}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /Jan 1/ }))
    expect(screen.getByTestId('pinned-day')).toBeInTheDocument()

    rerender(
      <UsageDailyTrendChart
        days={[day('2026-02-01', { codex: 10_000 }), day('2026-02-02', { codex: 20_000 })]}
        providers={providers}
      />
    )
    expect(screen.queryByTestId('pinned-day')).toBeNull()
    expect(screen.getAllByRole('button', { pressed: false })).toHaveLength(2)
  })

  it('overlays a right-axis completed-issues line that toggles off but stays in day details', () => {
    const days = [day('2026-01-01', { codex: 60_000 }), day('2026-01-02', { codex: 200_000 })]
    const providers = [provider('codex', 'Codex')]
    const completedIssues = {
      status: 'ok' as const,
      countByDay: new Map([
        ['2026-01-01', 2],
        ['2026-01-02', 4]
      ])
    }
    const { container } = render(
      <UsageDailyTrendChart days={days} providers={providers} completedIssues={completedIssues} />
    )

    // Right axis shows the window max and zero; the line is an SVG overlay.
    expect(container.querySelector('polyline')).not.toBeNull()
    expect(screen.getByText('4')).toBeInTheDocument()
    const toggle = screen.getByRole('button', { name: 'Completed issues' })
    expect(toggle).toHaveAttribute('aria-pressed', 'true')

    // Hover detail carries both numbers for the same day.
    fireEvent.click(screen.getByRole('button', { name: /Jan 1 · 60\.0k tokens · 2 issues/ }))
    expect(screen.getByTestId('pinned-day')).toHaveTextContent('2 issues')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(container.querySelector('polyline')).toBeNull()
    // The pinned detail keeps both numbers even with the line off.
    expect(screen.getByTestId('pinned-day')).toHaveTextContent('2 issues')
  })

  it('says completed-issue data is unavailable instead of drawing a fake zero line', () => {
    const { container } = render(
      <UsageDailyTrendChart
        days={[day('2026-01-01', { codex: 60_000 }), day('2026-01-02', { codex: 200_000 })]}
        providers={[provider('codex', 'Codex')]}
        completedIssues={{ status: 'unavailable' }}
      />
    )

    expect(screen.getByText('Completed-issue data unavailable')).toBeInTheDocument()
    expect(container.querySelector('polyline')).toBeNull()
    expect(screen.getByRole('button', { name: /Jan 1 · 60\.0k tokens$/ })).toBeInTheDocument()
  })

  it('says which window held no usage instead of claiming the whole range is empty', () => {
    render(
      <UsageDailyTrendChart
        days={[day('2026-01-01', {}), day('2026-01-02', {})]}
        providers={[provider('codex', 'Codex')]}
      />
    )

    expect(screen.getByText('No usage recorded in the last 2 days')).toBeInTheDocument()
  })
})
