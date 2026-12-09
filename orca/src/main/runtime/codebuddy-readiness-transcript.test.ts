import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDraftPasteReadyScanner } from '../../shared/draft-paste-ready-scanner'
import { TUI_AGENT_CONFIG } from '../../shared/tui-agent-config'

// The committed capture of a real `codebuddy --dangerously-skip-permissions` 2.190.0
// startup in a trusted workspace. Every rule below is written against these bytes;
// see docs/reference/agent-pty-transcript-capture.md.
const TRANSCRIPT = readFileSync(
  join(__dirname, '__fixtures__', 'codebuddy-composer-ready.txt'),
  'utf8'
)

// A real DELIVER probe: --send pasted the prompt into the composer at 4s and pressed Enter,
// and the first turn completed ("Worked for 1s"). Committed as the end-to-end evidence (#220).
const DELIVER_TRANSCRIPT = readFileSync(
  join(__dirname, '__fixtures__', 'codebuddy-deliver-after-composer.txt'),
  'utf8'
)
const DELIVERED_PROMPT = 'Reply with the single word OK.'

const ESC = String.fromCharCode(27)
const DECSET_BRACKETED_PASTE = `${ESC}[?2004h`
const COMPOSER_CARET = `${ESC}[7m ${ESC}[27m`

// Read the signal the app actually wires for CodeBuddy, so removing it fails here
// instead of silently falling back to the quiet window that caused #220.
const SIGNAL =
  TUI_AGENT_CONFIG.codebuddy.draftPasteReadySignal ?? 'render-quiet-after-bracketed-paste'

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

describe('CodeBuddy readiness from captured terminal bytes', () => {
  const caretIndex = TRANSCRIPT.indexOf(COMPOSER_CARET)

  it('captured a composer caret well after the handshake and banner', () => {
    expect(SIGNAL).toBe('codebuddy-composer-prompt')
    expect(TRANSCRIPT.indexOf(DECSET_BRACKETED_PASTE)).toBeGreaterThan(-1)
    expect(caretIndex).toBeGreaterThan(TRANSCRIPT.indexOf('CodeBuddy Code'))
  })

  it('never paints DECTCEM show-cursor or enters the alternate screen', () => {
    // Why: neither the cursor-gated nor the alt-screen signal applies; the CodeBuddy
    // signal exists because the app has no other structural ready marker.
    expect(TRANSCRIPT).not.toContain(`${ESC}[?25h`)
    expect(TRANSCRIPT).not.toContain(`${ESC}[?1049h`)
  })

  it('stays unready through the shell handshake and banner, before the composer', () => {
    const scanner = createDraftPasteReadyScanner(SIGNAL)
    const prefix = TRANSCRIPT.slice(0, caretIndex)
    // Why: this is the #220 timing — 2004 and the banner are already on screen and the
    // process owns the PTY, but no composer marker exists yet.
    expect(scanner.observe(prefix)).toEqual({ ready: false, armQuietTimer: false })
  })

  it('fires on the composer caret and never before it', () => {
    const readyAt = firstReadyAt(TRANSCRIPT, 1024)
    expect(readyAt).not.toBeNull()
    expect(readyAt!).toBeGreaterThanOrEqual(caretIndex)
    expect(readyAt!).toBeLessThan(caretIndex + 1024)
  })

  it('does not fall back to the quiet window while the composer is missing', () => {
    const scanner = createDraftPasteReadyScanner(SIGNAL)
    scanner.observe(`${DECSET_BRACKETED_PASTE}CodeBuddy Code v2.190.0`)
    expect(scanner.observe('banner repaint without a composer')).toEqual({
      ready: false,
      armQuietTimer: false
    })
  })
})

describe('CodeBuddy delivery after the composer marker', () => {
  it('pastes the prompt after the caret, and the first turn runs', () => {
    const caret = DELIVER_TRANSCRIPT.indexOf(COMPOSER_CARET)
    const prompt = DELIVER_TRANSCRIPT.indexOf(DELIVERED_PROMPT)
    const turnDone = DELIVER_TRANSCRIPT.indexOf('Worked for 1s')
    expect(caret).toBeGreaterThan(-1)
    expect(prompt).toBeGreaterThan(caret)
    expect(turnDone).toBeGreaterThan(prompt)
    // Why: the acceptance criterion is one paste, not merely "a paste after the caret" — a
    // second write would echo the prompt again, which is how #220's early write showed up.
    expect(DELIVER_TRANSCRIPT.split(DELIVERED_PROMPT)).toHaveLength(2)
  })

  it('reports readiness before the delivered prompt is echoed', () => {
    const readyAt = firstReadyAt(DELIVER_TRANSCRIPT, 1024)
    const prompt = DELIVER_TRANSCRIPT.indexOf(DELIVERED_PROMPT)
    expect(readyAt).not.toBeNull()
    expect(readyAt!).toBeLessThan(prompt)
  })
})
