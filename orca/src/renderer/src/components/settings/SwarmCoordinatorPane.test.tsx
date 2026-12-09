// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultSettings } from '../../../../shared/constants'
import type { GlobalSettings } from '../../../../shared/global-settings-types'
import { useAppStore } from '../../store'
import { SwarmCoordinatorPane } from './SwarmCoordinatorPane'
import { getSwarmCoordinatorPaneSearchEntries } from './swarm-coordinator-search'
import { matchesSettingsSearch } from './settings-search'

let root: Root | null = null
let container: HTMLDivElement | null = null
const updateSettings = vi.fn()

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function setNativeValue(input: HTMLInputElement, text: string): void {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setValue?.call(input, text)
}

function setNativeTextareaValue(textarea: HTMLTextAreaElement, text: string): void {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  setValue?.call(textarea, text)
}

async function renderPane(
  settings: GlobalSettings = getDefaultSettings('/tmp')
): Promise<HTMLDivElement> {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(<SwarmCoordinatorPane settings={settings} updateSettings={updateSettings} />)
  })
  return container
}

function previewTrigger(rendered: HTMLDivElement): HTMLButtonElement | undefined {
  return Array.from(rendered.querySelectorAll('button')).find((button) =>
    button.textContent?.startsWith('Text the brief will carry')
  )
}

describe('SwarmCoordinatorPane', () => {
  beforeEach(() => {
    useAppStore.setState({ settingsSearchQuery: '' })
    updateSettings.mockReset()
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount()
      })
    }
    root = null
    container?.remove()
    container = null
  })

  it('shows the launch authorization form and keeps the preview closed', async () => {
    const rendered = await renderPane()

    expect(rendered.querySelector('input[aria-label="Attempts per Task"]')).not.toBeNull()
    expect(rendered.querySelector('input[aria-label="Evidence archive"]')).not.toBeNull()
    expect(previewTrigger(rendered)).toBeDefined()
    expect(rendered.querySelector('[data-swarm-launch-terms-preview]')).toBeNull()
  })

  it('loads the saved older free text into the supplement without guessing fields', async () => {
    // Why: the legacy sentence is carried over verbatim as prose. Parsing "budget: 40" into the
    // budget field would be an authorization the user never confirmed.
    const rendered = await renderPane({
      ...getDefaultSettings('/tmp'),
      swarmLaunchTerms: 'budget: 40'
    })
    const textarea = rendered.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Supplement (adds to the fields, never overrides them)"]'
    )
    if (!textarea) {
      throw new Error('Swarm launch terms supplement was not rendered')
    }
    expect(textarea.value).toBe('budget: 40')
    expect(rendered.querySelector('input[aria-label="USD amount"]')).toBeNull()
  })

  it('saves the structured fields and clears the legacy record it carried over', async () => {
    const rendered = await renderPane({
      ...getDefaultSettings('/tmp'),
      swarmLaunchTerms: 'budget: 40'
    })
    const attempts = rendered.querySelector<HTMLInputElement>(
      'input[aria-label="Attempts per Task"]'
    )
    if (!attempts) {
      throw new Error('Attempts per Task input was not rendered')
    }

    await act(async () => {
      setNativeValue(attempts, '3')
      attempts.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(updateSettings).toHaveBeenCalledTimes(1)
    expect(updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        swarmLaunchTerms: '',
        swarmLaunchTermsStructured: expect.objectContaining({
          attemptsPerTask: 3,
          supplement: 'budget: 40'
        })
      })
    )
  })

  it('refuses to save a relative writable root and says so', async () => {
    const rendered = await renderPane()
    const root = rendered.querySelector<HTMLInputElement>('input[aria-label="Evidence archive"]')
    if (!root) {
      throw new Error('Evidence archive input was not rendered')
    }

    await act(async () => {
      setNativeValue(root, 'archive/run-7')
      root.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(updateSettings).not.toHaveBeenCalled()
    expect(rendered.textContent).toContain('Use an absolute path on the executing host')
    expect(rendered.textContent).toContain('Not saved')
  })

  it('previews the exact text the brief will carry once expanded', async () => {
    const rendered = await renderPane({
      ...getDefaultSettings('/tmp'),
      swarmLaunchTermsStructured: {
        version: 1,
        budget: { mode: 'usd', usd: 40 },
        deadline: '',
        attemptsPerTask: 3,
        writableRoots: { devWorktree: '', evidenceArchive: '', ledger: '', extra: [] },
        permissions: {
          deliver: 'allow',
          openPullRequest: 'unset',
          merge: 'unset',
          mergeTargetBranch: '',
          publishControlPlane: 'unset',
          switchControlPlanePointer: 'unset',
          restartService: 'unset',
          startIsolatedDevRuntime: 'unset',
          productionRuntimeContrast: 'unset'
        },
        supplement: ''
      }
    })

    await act(async () => {
      previewTrigger(rendered)?.click()
    })

    const preview = rendered.querySelector('[data-swarm-launch-terms-preview]')
    expect(preview?.textContent).toContain('预算：USD 40.00 上限')
    expect(preview?.textContent).toContain('每 Task 尝试上限：3 次（含首次尝试）')
    expect(preview?.textContent).toContain('- 仅交付：允许')
  })

  it('commits the supplement on blur as part of the structured value', async () => {
    const rendered = await renderPane()
    const textarea = rendered.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Supplement (adds to the fields, never overrides them)"]'
    )
    if (!textarea) {
      throw new Error('Swarm launch terms supplement was not rendered')
    }

    await act(async () => {
      setNativeTextareaValue(textarea, '部署到 test 环境需审批后')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })

    expect(updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        swarmLaunchTermsStructured: expect.objectContaining({
          supplement: '部署到 test 环境需审批后'
        })
      })
    )
  })

  it('renders the form when the query only matches the section description', async () => {
    // Why: the sidebar and the section header match on the nav description too (“supervised Swarm”
    // is not an entry keyword). A pane-level gate on the entries alone used to leave that hit with a
    // rendered header and an empty card.
    useAppStore.setState({ settingsSearchQuery: 'supervised' })

    const rendered = await renderPane()

    expect(rendered.querySelector('input[aria-label="Attempts per Task"]')).not.toBeNull()
  })

  it('finds the launch terms through settings search', () => {
    expect(matchesSettingsSearch('launch terms', getSwarmCoordinatorPaneSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('swarm coordinator', getSwarmCoordinatorPaneSearchEntries())).toBe(
      true
    )

    useAppStore.setState({ settingsSearchQuery: 'launch terms' })
    const markup = renderToStaticMarkup(
      <SwarmCoordinatorPane settings={getDefaultSettings('/tmp')} updateSettings={updateSettings} />
    )

    expect(markup).toContain('Swarm Coordinator launch terms')
    expect(markup).toContain('textarea')
  })
})
