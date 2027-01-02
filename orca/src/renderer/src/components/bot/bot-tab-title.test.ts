import { describe, expect, it } from 'vitest'
import type { TerminalTab } from '../../../../shared/terminal-tab-types'
import { resolveBotTabTitle, resolveBotTaskTitle } from './bot-tab-title'

const tab = (overrides: Partial<TerminalTab>): TerminalTab => ({
  id: 't1',
  ptyId: null,
  title: 'live title',
  worktreeId: '__orca_bot__',
  customTitle: null,
  color: null,
  sortOrder: 0,
  createdAt: 1,
  ...overrides
})

describe('resolveBotTabTitle', () => {
  it('prefers customTitle over the bound task title and live title', () => {
    const info = resolveBotTabTitle({
      tab: tab({ customTitle: 'My session', title: '✳ Edit parser' }),
      taskTitle: 'Bound task',
      generatedTitlesEnabled: true,
      activitySummary: 'Reading files'
    })
    expect(info.label).toBe('My session')
    expect(info.tooltip).toBe('My session · Reading files')
    expect(info.seed).toBe('My session')
  })

  it('uses the bound BotTask title when no customTitle exists', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Codex', generatedTitle: 'Generated name' }),
      taskTitle: 'Fix the flaky test',
      generatedTitlesEnabled: true
    })
    expect(info.label).toBe('Fix the flaky test')
    expect(info.seed).toBe('Fix the flaky test')
  })

  it('falls through to generatedTitle when generated titles are enabled', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Claude', generatedTitle: 'Refactor auth flow' }),
      generatedTitlesEnabled: true
    })
    expect(info.label).toBe('Refactor auth flow')
  })

  it('ignores generatedTitle when the setting is disabled', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Claude', generatedTitle: 'Refactor auth flow' }),
      generatedTitlesEnabled: false
    })
    expect(info.label).not.toBe('Refactor auth flow')
  })

  it('strips agent decoration from the live title for agent tabs', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: '✳ Fix login bug', launchAgent: 'claude' }),
      generatedTitlesEnabled: false
    })
    expect(info.label).toBe('Fix login bug')
  })

  it('keeps the decoration when the tab has no launchAgent', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: '✳ Fix login bug' }),
      generatedTitlesEnabled: false
    })
    expect(info.label).toBe('✳ Fix login bug')
  })

  it('composes the activity summary into label and tooltip for agent-name titles', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Claude' }),
      generatedTitlesEnabled: false,
      activitySummary: 'Edit parser.ts'
    })
    // A bare harness name carries no work, so the live activity line wins.
    expect(info.label).toBe('Edit parser.ts')
    expect(info.tooltip).toBe('Claude · Edit parser.ts')
  })

  it('returns an empty taskTitle as unbound', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Live work item' }),
      taskTitle: '   ',
      generatedTitlesEnabled: false
    })
    expect(info.label).toBe('Live work item')
  })

  it('lets a generated title override a persisted "Terminal N" task title', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Terminal 3', generatedTitle: 'Fix the flaky test' }),
      taskTitle: 'Terminal 3',
      generatedTitlesEnabled: true
    })
    expect(info.label).toBe('Fix the flaky test')
  })

  it('lets an aiVault title override a persisted "Terminal N" task title', () => {
    const info = resolveBotTabTitle({
      tab: tab({
        title: 'Terminal 3',
        aiVaultTitle: { agent: 'claude', sessionId: 's1', title: 'Vault conversation' }
      }),
      taskTitle: 'Terminal 3',
      generatedTitlesEnabled: false
    })
    expect(info.label).toBe('Vault conversation')
  })

  it('still shows a real task title over dynamic titles', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Terminal 3', generatedTitle: 'Fix the flaky test' }),
      taskTitle: 'Payments refactor',
      generatedTitlesEnabled: true
    })
    expect(info.label).toBe('Payments refactor')
  })

  it('keeps the placeholder label when no dynamic title exists', () => {
    const info = resolveBotTabTitle({
      tab: tab({ title: 'Terminal 3' }),
      taskTitle: 'Terminal 3',
      generatedTitlesEnabled: true
    })
    expect(info.label).toBe('Terminal 3')
  })
})

describe('resolveBotTaskTitle', () => {
  it('prefers the generated title over a "Terminal N" live title', () => {
    expect(
      resolveBotTaskTitle({
        tab: tab({ title: 'Terminal 3', generatedTitle: 'Refactor auth flow' }),
        generatedTitlesEnabled: true
      })
    ).toBe('Refactor auth flow')
  })

  it('ignores generatedTitle when generated titles are disabled', () => {
    expect(
      resolveBotTaskTitle({
        tab: tab({ title: 'Terminal 3', generatedTitle: 'Refactor auth flow' }),
        generatedTitlesEnabled: false
      })
    ).toBe('BOT')
  })

  it('uses the customTitle and the stripped live title before placeholders', () => {
    expect(
      resolveBotTaskTitle({
        tab: tab({ title: 'Terminal 3', customTitle: 'My session' }),
        generatedTitlesEnabled: true
      })
    ).toBe('My session')
    expect(
      resolveBotTaskTitle({
        tab: tab({ title: '✳ Fix login bug', launchAgent: 'claude' }),
        generatedTitlesEnabled: false
      })
    ).toBe('Fix login bug')
  })

  it('mines a readable title from the conversation when the tab has none', () => {
    expect(
      resolveBotTaskTitle({
        tab: tab({ title: 'Terminal 3' }),
        generatedTitlesEnabled: true,
        conversation: 'please fix the login bug\nmore scrollback'
      })
    ).toBe('Fix the login bug')
  })

  it('falls back to BOT when nothing semantic is available', () => {
    expect(
      resolveBotTaskTitle({ tab: tab({ title: 'Terminal 3' }), generatedTitlesEnabled: true })
    ).toBe('BOT')
    expect(resolveBotTaskTitle({ tab: undefined, generatedTitlesEnabled: true })).toBe('BOT')
  })
})
