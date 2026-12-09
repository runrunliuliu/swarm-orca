// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArchivedSessionRelease } from './resource-usage-archived-sessions'

vi.mock('@/i18n/i18n', () => ({
  i18n: { language: 'en' },
  translate: (_key: string, fallback: string, values?: Record<string, string>) =>
    values
      ? Object.entries(values).reduce(
          (text, [token, value]) => text.replace(`{{${token}}}`, value),
          fallback
        )
      : fallback
}))

import { renderResourceUsageArchivedReleaseDialog } from './resource-usage-archived-release-dialog'

const REQUEST: ArchivedSessionRelease = {
  worktreeIds: ['repo::/delivered-a', 'repo::/delivered-b'],
  sessionCount: 3,
  memory: 216_600_000
}

describe('archived session release confirmation', () => {
  let container: HTMLDivElement
  let root: Root

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  function renderDialog(
    releaseConfirm: ArchivedSessionRelease | null,
    runReleaseConfirmed: () => Promise<void> = async () => {}
  ): void {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root.render(
        renderResourceUsageArchivedReleaseDialog({
          releaseConfirm,
          setReleaseConfirm: () => {},
          releasing: false,
          runReleaseConfirmed
        })
      )
    })
  }

  it('quotes the count, the workspaces and the memory it frees', () => {
    // Why: the operator confirms a specific set, so the numbers here must be the request's own —
    // not a re-derivation that could disagree with the rows the section rendered.
    renderDialog(REQUEST)

    const text = document.body.textContent ?? ''
    expect(text).toContain('3 session(s) in 2 workspace(s)')
    expect(text).toContain('206.6 MB')
    // Why both halves: the action sleeps the workspace, which also tears its browser tabs down.
    // A confirmation that only promised the terminal records would understate what it does.
    expect(text).toContain('Browser tabs in these workspaces close too')
    expect(text).toContain('Terminal tabs, layouts and scrollback are kept')
  })

  it('omits the memory line when the set has no local sample', () => {
    renderDialog({ ...REQUEST, memory: null })

    const text = document.body.textContent ?? ''
    expect(text).toContain('3 session(s) in 2 workspace(s)')
    expect(text).not.toContain('Measured memory they hold')
  })

  it('stops nothing until the operator confirms', () => {
    const runReleaseConfirmed = vi.fn(async () => {})
    renderDialog(REQUEST, runReleaseConfirmed)

    expect(runReleaseConfirmed).not.toHaveBeenCalled()
    const releaseButton = [...document.body.querySelectorAll('button')].find(
      (button) => button.textContent === 'Release sessions'
    )
    expect(releaseButton).not.toBeUndefined()
    act(() => releaseButton?.click())
    expect(runReleaseConfirmed).toHaveBeenCalledTimes(1)
  })
})
