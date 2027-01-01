import { describe, expect, it } from 'vitest'
import { resolveWindowShortcutAction, type WindowShortcutInput } from './window-shortcut-policy'

const BOT_CHORD: WindowShortcutInput = {
  code: 'KeyB',
  key: 'b',
  meta: true,
  control: false,
  alt: false,
  shift: true
}

describe('resolveWindowShortcutAction view.toggleBot', () => {
  it('resolves the default summon chord on macOS and Linux/Windows', () => {
    expect(resolveWindowShortcutAction(BOT_CHORD, 'darwin')).toEqual({ type: 'toggleBotView' })
    expect(
      resolveWindowShortcutAction({ ...BOT_CHORD, meta: false, control: true }, 'linux')
    ).toEqual({ type: 'toggleBotView' })
    expect(
      resolveWindowShortcutAction({ ...BOT_CHORD, meta: false, control: true }, 'win32')
    ).toEqual({ type: 'toggleBotView' })
  })

  it('keeps the chord live while a terminal owns focus under terminal-first policy', () => {
    // Why: allowInTerminal is what lets the summon shortcut fire from inside a
    // focused PTY/TUI regardless of the user's terminal shortcut policy (#777).
    expect(
      resolveWindowShortcutAction(BOT_CHORD, 'darwin', undefined, {
        context: 'terminal',
        terminalShortcutPolicy: 'terminal-first'
      })
    ).toEqual({ type: 'toggleBotView' })
  })

  it('honors a remapped binding and unbinds the default chord', () => {
    const overrides = { 'view.toggleBot': ['Mod+Alt+B'] }
    expect(resolveWindowShortcutAction(BOT_CHORD, 'darwin', overrides)).toBeNull()
    expect(
      resolveWindowShortcutAction({ ...BOT_CHORD, alt: true, shift: false }, 'darwin', overrides)
    ).toEqual({ type: 'toggleBotView' })
  })
})
