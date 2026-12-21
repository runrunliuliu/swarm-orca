// @vitest-environment happy-dom

import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { NewWorkspaceComposerLaunchModeSection } from './NewWorkspaceComposerLaunchModeSection'
import type { NewWorkspaceLaunchMode } from '@/lib/swarm-launch-prompt'

type SectionProps = React.ComponentProps<typeof NewWorkspaceComposerLaunchModeSection>

function renderSection(overrides: Partial<SectionProps> = {}): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  act(() => {
    createRoot(container).render(
      <NewWorkspaceComposerLaunchModeSection
        launchMode="single"
        onLaunchModeChange={() => {}}
        maxWorkers="4"
        onMaxWorkersChange={() => {}}
        coordinatorAgentLabel="pi"
        taskSourceLabel="#123"
        {...overrides}
      />
    )
  })
  return container
}

function segmentLabels(container: HTMLDivElement): string[] {
  return [...container.querySelectorAll('button[aria-pressed]')].map(
    (button) => button.textContent ?? ''
  )
}

function launchModeRoot(container: HTMLDivElement): HTMLElement | null {
  return container.querySelector('[data-new-workspace-launch-mode]')
}

function maxWorkersInput(container: HTMLDivElement): HTMLInputElement | null {
  return container.querySelector('input')
}

describe('NewWorkspaceComposerLaunchModeSection', () => {
  let container: HTMLDivElement | null = null

  afterEach(() => {
    container?.remove()
    container = null
  })

  it('offers all four start modes and selects the single agent by default', () => {
    container = renderSection()

    expect(segmentLabels(container)).toEqual([
      '◇Single agent',
      '◈Swarm Coordinator',
      '◎Peer Swarm',
      '◐Mentored'
    ])
    expect(container.querySelector('button[aria-pressed="true"]')?.textContent).toBe(
      '◇Single agent'
    )
    expect(launchModeRoot(container)?.getAttribute('data-new-workspace-launch-mode')).toBe('single')
  })

  it('reports a mode change instead of switching on its own', () => {
    const modes: NewWorkspaceLaunchMode[] = []
    container = renderSection({ onLaunchModeChange: (next) => modes.push(next) })

    act(() => {
      ;[...container!.querySelectorAll('button')].at(1)?.click()
    })

    expect(modes).toEqual(['swarm'])
    expect(launchModeRoot(container)?.getAttribute('data-new-workspace-launch-mode')).toBe('single')
  })

  it('hides the worker cap and summary while a single agent starts', () => {
    container = renderSection()

    expect(maxWorkersInput(container)).toBeNull()
    expect(container.textContent).not.toContain('max_workers')
  })

  it('shows the worker cap, the read-only summary and the authorization hint', () => {
    container = renderSection({ launchMode: 'swarm' })

    expect(maxWorkersInput(container)?.value).toBe('4')
    expect(container.textContent).toContain('Coordinator = pi')
    expect(container.textContent).toContain('Workers ≤ 4')
    expect(container.textContent).toContain('Task source = #123')
    expect(container.textContent).toContain('records it as blocked')
  })

  it('shows the resolved authorization summary before create', () => {
    // Why: the confirm surface has to show what the brief will carry, so a stale settings value
    // cannot be discovered only after the Coordinator is running.
    container = renderSection({
      launchMode: 'swarm',
      launchTermsSummary: '本次启动授权：\n预算：USD 40.00 上限'
    })

    const summary = container.querySelector('[data-new-workspace-launch-terms-summary]')
    expect(summary?.textContent).toContain('Authorization this launch carries')
    expect(summary?.textContent).toContain('预算：USD 40.00 上限')
    expect(summary?.textContent).toContain('a change never reaches a session that already started')
  })

  it('renders the Peer block only in Peer mode, and says when it is unwired', () => {
    container = renderSection({ launchMode: 'peer' })

    expect(container.querySelector('[data-new-workspace-peer]')).toBeNull()
    expect(container.textContent).toContain('Peer launch is not wired on this surface')
    expect(maxWorkersInput(container)).toBeNull()
  })

  it('renders the Mentored block only in Mentored mode, and says when it is unwired', () => {
    container = renderSection({ launchMode: 'mentored' })

    expect(container.querySelector('[data-new-workspace-mentor]')).toBeNull()
    expect(container.textContent).toContain('Mentored launch is not wired on this surface')
    expect(maxWorkersInput(container)).toBeNull()
  })

  it('renders the wired Mentored block in Mentored mode only', () => {
    container = renderSection({
      launchMode: 'mentored',
      onMentorAgentChange: () => {},
      mentorAgents: []
    })

    expect(container.querySelector('[data-new-workspace-mentor]')).not.toBeNull()
    expect(container.textContent).toContain('Pick a Mentor agent')
    expect(container.textContent).not.toContain('Mentored launch is not wired')

    container.remove()
    container = renderSection({
      launchMode: 'single',
      onMentorAgentChange: () => {},
      mentorAgents: []
    })
    expect(container.querySelector('[data-new-workspace-mentor]')).toBeNull()
  })

  it('shows no authorization summary for a single agent or an empty term set', () => {
    container = renderSection({ launchMode: 'single', launchTermsSummary: '预算：USD 40.00 上限' })
    expect(container.querySelector('[data-new-workspace-launch-terms-summary]')).toBeNull()

    container.remove()
    container = renderSection({ launchMode: 'swarm', launchTermsSummary: '' })
    expect(container.querySelector('[data-new-workspace-launch-terms-summary]')).toBeNull()
  })

  it('reports the raw field text so the composer can gate submit', () => {
    const values: string[] = []
    container = renderSection({ launchMode: 'swarm', onMaxWorkersChange: (n) => values.push(n) })

    const input = maxWorkersInput(container)!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, '0')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(values).toEqual(['0'])
  })

  it('flags an invalid cap in the field without touching the footer error', () => {
    container = renderSection({ launchMode: 'swarm', maxWorkers: '0' })

    expect(maxWorkersInput(container)?.getAttribute('aria-invalid')).toBe('true')
    expect(container.textContent).toContain('Enter a whole number from 1 to 1000.')
    expect(container.textContent).toContain('Workers ≤ —')
  })

  it('flags a cap above the form limit', () => {
    container = renderSection({ launchMode: 'swarm', maxWorkers: '1001' })

    expect(maxWorkersInput(container)?.getAttribute('aria-invalid')).toBe('true')
    expect(container.textContent).toContain('Enter a whole number from 1 to 1000.')
    expect(container.textContent).toContain('Workers ≤ —')
  })

  it('clears the field message again once the cap parses', () => {
    container = renderSection({ launchMode: 'swarm', maxWorkers: '6' })

    expect(maxWorkersInput(container)?.getAttribute('aria-invalid')).toBe('false')
    expect(container.textContent).not.toContain('Enter a whole number from 1 to 1000.')
    expect(container.textContent).toContain('Workers ≤ 6')
  })

  it('asks for a Coordinator agent when none is selected', () => {
    container = renderSection({ launchMode: 'swarm', coordinatorAgentLabel: null })

    expect(container.textContent).toContain('Pick an agent to run the Coordinator.')
  })

  it('says nothing is linked instead of inventing a task source', () => {
    container = renderSection({
      launchMode: 'swarm',
      taskSourceLabel: null,
      coordinatorAgentLabel: null
    })

    expect(container.textContent).toContain('Task source = not linked')
    expect(container.textContent).toContain('Coordinator = no agent')
  })
})
