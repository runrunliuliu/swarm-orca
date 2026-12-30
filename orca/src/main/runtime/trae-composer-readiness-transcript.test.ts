import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDraftPasteReadyScanner } from '../../shared/draft-paste-ready-scanner'
import { TUI_AGENT_CONFIG } from '../../shared/tui-agent-config'

// The committed capture of a real `traecli --no-daemon` 0.228.0 startup in a trusted
// Orca worktree (macOS arm64), startup only — no task input. Every rule below is
// written against these bytes; see docs/reference/agent-pty-transcript-capture.md.
const TRANSCRIPT = readFileSync(
  join(__dirname, '__fixtures__', 'trae-composer-ready.txt'),
  'utf8'
)

const ESC = String.fromCharCode(27)
const DECSET_BRACKETED_PASTE = `${ESC}[?2004h`
// The only composer-footer bytes that stay contiguous through Trae's cell-positioned
// repaints: `Workspace Edit`, `for agents` and the arrows are all split by cursor
// jumps, while `(shift+tab to cycle)` is painted as one run (#729).
const COMPOSER_HINT = 'shift+tab'

// Read the signal the app actually wires for Trae, so removing it fails here
// instead of silently falling back to the quiet window that caused #729.
const SIGNAL = TUI_AGENT_CONFIG.trae.draftPasteReadySignal ?? 'render-quiet-after-bracketed-paste'

function firstReadyAt(data: string, size: number): number | null {
  const scanner = createDraftPasteReadyScanner(SIGNAL)
  for (let offset = 0; offset < data.length; offset += size) {
    const chunk = data.slice(offset, offset + size)
    if (scanner.observe(chunk).ready) {
      return offset + chunk.length
    }
  }
  return null
}

describe('Trae composer readiness from captured terminal bytes', () => {
  const hintIndex = TRANSCRIPT.indexOf(COMPOSER_HINT)

  it('wires the dedicated signal with the 20s draft-paste budget', () => {
    expect(SIGNAL).toBe('trae-composer-prompt')
    expect(TUI_AGENT_CONFIG.trae.draftPasteReadyTimeoutMs).toBe(20_000)
  })

  it('captured the footer hint once, after the handshake and the loading composer', () => {
    expect(TRANSCRIPT.indexOf(DECSET_BRACKETED_PASTE)).toBeGreaterThan(-1)
    expect(hintIndex).toBeGreaterThan(TRANSCRIPT.indexOf('Ask TRAE CLI'))
    // Why: both rejected markers really do appear earlier in this capture — `❯` in
    // the loading composer and `Context …% left` in an MCP-boot repaint — so the
    // prefix test below proves the footer hint is what gates readiness.
    expect(TRANSCRIPT.indexOf('❯')).toBeGreaterThan(-1)
    expect(TRANSCRIPT.indexOf('❯')).toBeLessThan(hintIndex)
    expect(TRANSCRIPT.indexOf('Context')).toBeGreaterThan(-1)
    expect(TRANSCRIPT.indexOf('Context')).toBeLessThan(hintIndex)
    expect(TRANSCRIPT.split(COMPOSER_HINT)).toHaveLength(2)
  })

  it('stays unready through the handshake, banner, and every pre-footer frame', () => {
    const scanner = createDraftPasteReadyScanner(SIGNAL)
    const prefix = TRANSCRIPT.slice(0, hintIndex)
    // Why: this is the #729 timing — DECSET 2004, `❯`, and `Context 100% left` are
    // all already on screen while the composer footer has not painted yet.
    expect(scanner.observe(prefix)).toEqual({ ready: false, armQuietTimer: false })
  })

  it('fires on the footer hint and never before it', () => {
    const readyAt = firstReadyAt(TRANSCRIPT, 1024)
    expect(readyAt).not.toBeNull()
    expect(readyAt!).toBeGreaterThanOrEqual(hintIndex)
    expect(readyAt!).toBeLessThan(hintIndex + 1024)
  })

  it('does not fall back to the quiet window while the composer is missing', () => {
    const scanner = createDraftPasteReadyScanner(SIGNAL)
    scanner.observe(`${DECSET_BRACKETED_PASTE}TRAE CLI (v0.228.0)`)
    expect(scanner.observe('banner repaint without the composer footer')).toEqual({
      ready: false,
      armQuietTimer: false
    })
  })
})
