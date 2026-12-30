import { describe, expect, it } from 'vitest'
import { createDraftPasteReadyScanner } from './draft-paste-ready-scanner'

const DECSET_BRACKETED_PASTE = '\x1b[?2004h'
const SHOW_CURSOR = '\x1b[?25h'
const HIDE_CURSOR = '\x1b[?25l'
const CODEX_PROMPT = '\x1b[1m›\x1b[0m Ask Codex to do anything'
const CODEX_DYNAMIC_PROMPT = '\x1b[1m›\x1b[0m Implement {feature}'
const ALT_SCREEN_ENTER = '\x1b[?1049h'
const ALT_SCREEN_LEAVE = '\x1b[?1049l'
const GROK_ALT_SCREEN_ENTER = '\x1b[?1049h\x1b[?2004h\x1b[?25l'
const GROK_ALT_SCREEN_LEAVE = '\x1b[?1049l\x1b[?25h'
const GROK_COMPOSER_FRAME = '\x1b[38;2;80;80;88m│\x1b[38;2;200;200;200m❯ \x1b[0m'

describe('createDraftPasteReadyScanner', () => {
  describe('render-cursor-after-bracketed-paste (opencode / mimo-code)', () => {
    it('is ready when show-cursor renders after bracketed paste in one chunk', () => {
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      expect(scanner.observe(`${DECSET_BRACKETED_PASTE}${SHOW_CURSOR}`)).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })

    it('does not fire on bracketed paste alone, then fires once show-cursor arrives', () => {
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      // Why: opencode enables bracketed paste ~1.5-2s before its composer mounts
      // and stays SILENT in between. The cursor gates delivery and must NOT arm
      // the quiet window, which would otherwise fire during that silent gap and
      // paste before the composer exists.
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe('startup banner output')).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(SHOW_CURSOR)).toEqual({ ready: true, armQuietTimer: false })
    })

    it('resolves from a single replayed buffer holding both markers (SSH/remote replay path)', () => {
      // Why: the runtime waiter feeds recentPtyOutputById as one observe() call
      // when the agent emitted 2004 + show-cursor before the subscription
      // attached; a single combined buffer must still resolve.
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      expect(
        scanner.observe(`banner\n${DECSET_BRACKETED_PASTE}composer\n${SHOW_CURSOR}rest`)
      ).toEqual({ ready: true, armQuietTimer: false })
    })

    it('detects a bracketed-paste handshake split across a chunk boundary', () => {
      // Why: the pre-handshake `recent` ring must reassemble a \x1b[?2004h that
      // straddles two PTY packets, or cursor-gated readiness breaks for
      // fragmented startup output.
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      expect(scanner.observe('\x1b[?20')).toEqual({ ready: false, armQuietTimer: false })
      expect(scanner.observe('04h')).toEqual({ ready: false, armQuietTimer: false })
      expect(scanner.observe(SHOW_CURSOR)).toEqual({ ready: true, armQuietTimer: false })
    })

    it('detects show-cursor split across a later chunk boundary', () => {
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      scanner.observe(DECSET_BRACKETED_PASTE)
      // The escape sequence is split mid-bytes across two separate chunks.
      expect(scanner.observe('render noise \x1b[?')).toEqual({ ready: false, armQuietTimer: false })
      expect(scanner.observe('25h')).toEqual({ ready: true, armQuietTimer: false })
    })

    it('never arms the quiet window during the silent pre-composer gap', () => {
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      scanner.observe(DECSET_BRACKETED_PASTE)
      // Why: opencode is silent here; arming the quiet window would fire before
      // the composer mounts and pre-empt the cursor signal (the original bug).
      // Delivery waits for show-cursor, bounded by the caller's hard timeout.
      for (let i = 0; i < 5; i += 1) {
        expect(scanner.observe(`setup output ${i}`)).toEqual({ ready: false, armQuietTimer: false })
      }
    })

    it('does not treat hide-cursor as the ready signal', () => {
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      // \x1b[?25l (hide) must not be mistaken for \x1b[?25h (show).
      expect(scanner.observe(`${DECSET_BRACKETED_PASTE}${HIDE_CURSOR}`)).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })

    it('ignores show-cursor that appears before bracketed paste is enabled', () => {
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      // A pre-handshake cursor toggle must not trip readiness.
      expect(scanner.observe(SHOW_CURSOR)).toEqual({ ready: false, armQuietTimer: false })
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })
  })

  describe('codex-composer-prompt', () => {
    it('is ready on the composer glyph after bracketed paste and never arms the quiet timer', () => {
      const scanner = createDraftPasteReadyScanner('codex-composer-prompt')
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(CODEX_PROMPT)).toEqual({ ready: true, armQuietTimer: false })
    })

    it('detects the composer glyph inside a large first render chunk', () => {
      const scanner = createDraftPasteReadyScanner('codex-composer-prompt')
      expect(scanner.observe(`${DECSET_BRACKETED_PASTE}${CODEX_PROMPT}${'x'.repeat(900)}`)).toEqual(
        { ready: true, armQuietTimer: false }
      )
    })

    it('is ready when Codex renders its composer before enabling bracketed paste', () => {
      const scanner = createDraftPasteReadyScanner('codex-composer-prompt')
      expect(scanner.observe(`${ALT_SCREEN_ENTER}${CODEX_DYNAMIC_PROMPT}`)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })

    it('forgets a pre-anchor glyph when Codex leaves the alternate screen', () => {
      const scanner = createDraftPasteReadyScanner('codex-composer-prompt')
      scanner.observe(`${ALT_SCREEN_ENTER}${CODEX_DYNAMIC_PROMPT}${ALT_SCREEN_LEAVE}`)
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })

    it('ignores a stale shell glyph before bracketed paste is enabled', () => {
      const scanner = createDraftPasteReadyScanner('codex-composer-prompt')
      expect(scanner.observe('› codex\r\nstartup output')).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })

    it('never arms the quiet-window fallback', () => {
      const scanner = createDraftPasteReadyScanner('codex-composer-prompt')
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe('noise')).toEqual({ ready: false, armQuietTimer: false })
    })
  })

  describe('grok-composer-prompt', () => {
    it('is ready on the composer glyph after the alternate-screen switch', () => {
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      expect(scanner.observe(GROK_ALT_SCREEN_ENTER)).toEqual({ ready: false, armQuietTimer: true })
      expect(scanner.observe(GROK_COMPOSER_FRAME)).toEqual({ ready: true, armQuietTimer: false })
    })

    it('ignores a shell prompt glyph emitted before grok takes the screen', () => {
      // Why: `❯` is starship's / pure's default prompt too, and that prompt —
      // with its own DECSET 2004 — renders in the normal buffer while the shell
      // still owns the PTY. Firing there would paste the draft into the shell.
      // The shell's 2004 still arms the quiet floor, exactly as it does today
      // for every agent on the default signal.
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      expect(scanner.observe(`${DECSET_BRACKETED_PASTE}\x1b[32m❯\x1b[0m grok\r\n`)).toEqual({
        ready: false,
        armQuietTimer: true
      })
      expect(scanner.observe(GROK_ALT_SCREEN_ENTER)).toEqual({ ready: false, armQuietTimer: true })
      expect(scanner.observe(GROK_COMPOSER_FRAME)).toEqual({ ready: true, armQuietTimer: false })
    })

    it('resolves from a single replayed buffer holding both markers (SSH/remote replay path)', () => {
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      expect(scanner.observe(`${GROK_ALT_SCREEN_ENTER}logo frames${GROK_COMPOSER_FRAME}`)).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })

    it('keeps arming the quiet window so a missed composer frame still delivers', () => {
      // Why: grok renders differentially — the glyph is painted once, so a
      // scanner that attached after that frame would otherwise wait out the
      // caller's hard timeout. Output only goes quiet once startup settles.
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      scanner.observe(GROK_ALT_SCREEN_ENTER)
      expect(scanner.observe('logo shimmer frame')).toEqual({ ready: false, armQuietTimer: true })
    })

    it('arms the quiet window from DECSET 2004 when grok renders inline', () => {
      // Why: `--no-alt-screen` / `[ui] screen_mode = "minimal"` emits no 1049h,
      // so the glyph never anchors. The quiet window must still arm off 2004 or
      // readiness never resolves and the main-process caller drops the draft.
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({ ready: false, armQuietTimer: true })
      expect(scanner.observe(GROK_COMPOSER_FRAME)).toEqual({ ready: false, armQuietTimer: true })
    })

    it('does not treat a legacy-console `> ` prompt as the glyph', () => {
      // grok draws `> ` instead of `❯` on legacy Windows consoles; it is too
      // generic to match, so those launches ride the quiet window.
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      scanner.observe(GROK_ALT_SCREEN_ENTER)
      expect(scanner.observe('\x1b[38;2;80;80;88m│\x1b[0m> ')).toEqual({
        ready: false,
        armQuietTimer: true
      })
    })

    it('disarms when grok leaves the alternate screen before painting a composer', () => {
      // Why: grok entering the alt screen and then dying hands the terminal back to
      // the shell. A latched anchor would treat the shell's `❯` prompt as grok's
      // composer and paste the draft into the shell.
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      scanner.observe(GROK_ALT_SCREEN_ENTER)
      expect(scanner.observe(GROK_ALT_SCREEN_LEAVE)).toEqual({
        ready: false,
        armQuietTimer: true
      })
      expect(scanner.observe(`\x1b[32m❯\x1b[0m `)).toEqual({ ready: false, armQuietTimer: true })
    })

    it('ignores a shell prompt after an rc-file program used the alternate screen', () => {
      // Why: a pager/editor launched from the user's shell rc enters and leaves the
      // alt screen before grok is even launched; the prompt that follows is the
      // shell's, so the anchor must not survive the leave.
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      expect(
        scanner.observe(`rc pager${GROK_ALT_SCREEN_ENTER}paged${GROK_ALT_SCREEN_LEAVE}`)
      ).toEqual({ ready: false, armQuietTimer: true })
      expect(scanner.observe(`${DECSET_BRACKETED_PASTE}\x1b[32m❯\x1b[0m grok\r\n`)).toEqual({
        ready: false,
        armQuietTimer: true
      })
      // grok's own launch still resolves normally afterwards.
      expect(scanner.observe(GROK_ALT_SCREEN_ENTER)).toEqual({ ready: false, armQuietTimer: true })
      expect(scanner.observe(GROK_COMPOSER_FRAME)).toEqual({ ready: true, armQuietTimer: false })
    })

    it('ignores a glyph that precedes the alt-screen switch inside one chunk', () => {
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      expect(scanner.observe(`❯ ${GROK_ALT_SCREEN_ENTER}`)).toEqual({
        ready: false,
        armQuietTimer: true
      })
    })

    it('does not fire on a glyph that lands after the leave inside one chunk', () => {
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      scanner.observe(GROK_ALT_SCREEN_ENTER)
      expect(scanner.observe(`${GROK_ALT_SCREEN_LEAVE}\x1b[32m❯\x1b[0m `)).toEqual({
        ready: false,
        armQuietTimer: true
      })
    })

    it('detects the alt-screen anchor split across a chunk boundary', () => {
      const scanner = createDraftPasteReadyScanner('grok-composer-prompt')
      expect(scanner.observe('\x1b[?10')).toEqual({ ready: false, armQuietTimer: false })
      expect(scanner.observe('49h')).toEqual({ ready: false, armQuietTimer: false })
      expect(scanner.observe(GROK_COMPOSER_FRAME)).toEqual({ ready: true, armQuietTimer: false })
    })
  })

  describe('codebuddy-composer-prompt', () => {
    const CODEBUDDY_COMPOSER = '\x1b[38;2;184;191;197m>\x1b[39m \x1b[7m \x1b[27m\x1b[0m'
    const CODEBUDDY_BANNER =
      '\x1b[38;2;40;184;148m╭─── CodeBuddy Code v2.190.0 ───╮\x1b[39m\r\nTips for getting started\r\n'

    it('does not fire on the shell handshake or the banner, and never arms a quiet window', () => {
      const scanner = createDraftPasteReadyScanner('codebuddy-composer-prompt')
      // Why: the login shell emits DECSET 2004 and CodeBuddy paints its banner long before
      // the composer exists. Treating either as ready is the early-write bug (#220).
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(CODEBUDDY_BANNER)).toEqual({ ready: false, armQuietTimer: false })
      expect(scanner.observe('Run /init to create a CODEBUDDY.md file')).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })

    it('is ready when the reverse-video caret paints after the banner', () => {
      const scanner = createDraftPasteReadyScanner('codebuddy-composer-prompt')
      scanner.observe(DECSET_BRACKETED_PASTE + CODEBUDDY_BANNER)
      expect(scanner.observe(CODEBUDDY_COMPOSER)).toEqual({ ready: true, armQuietTimer: false })
    })

    it('does not mistake the trust dialog box for the composer', () => {
      const scanner = createDraftPasteReadyScanner('codebuddy-composer-prompt')
      const trustDialog = `${DECSET_BRACKETED_PASTE}╭──────────────────────────────╮\r\n│ Do you trust the files in this folder? │\r\n│   > 1. Trust folder only               │\r\n╰──────────────────────────────╯\r\n`
      expect(scanner.observe(trustDialog)).toEqual({ ready: false, armQuietTimer: false })
    })

    it('detects the caret split across a chunk boundary', () => {
      const scanner = createDraftPasteReadyScanner('codebuddy-composer-prompt')
      scanner.observe(DECSET_BRACKETED_PASTE + CODEBUDDY_BANNER)
      expect(scanner.observe('\x1b[38;2;184;191;197m>\x1b[39m \x1b[7m')).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(' \x1b[27m\x1b[0m')).toEqual({ ready: true, armQuietTimer: false })
    })

    it('resolves from a single replayed buffer holding the handshake, banner and caret', () => {
      const scanner = createDraftPasteReadyScanner('codebuddy-composer-prompt')
      expect(
        scanner.observe(DECSET_BRACKETED_PASTE + CODEBUDDY_BANNER + CODEBUDDY_COMPOSER)
      ).toEqual({ ready: true, armQuietTimer: false })
    })
  })
  describe('devin-composer-prompt', () => {
    const DEVIN_PLACEHOLDER =
      '\x1b[38;2;124;124;124mAsk Devin to build features, fix bugs, or work on your code\x1b[0m'
    const DEVIN_STARTUP =
      '\x1b]0;devin: scratch\x07\x1b]30;devin: scratch\x07\x1b[?u\x1b[c\x1b[?2004h\x1b[?1004h\x1b[6n\x1b[?2026h\r\n Devin CLI\r\n'

    it('does not fire on the handshake or the banner, and never arms a quiet window', () => {
      const scanner = createDraftPasteReadyScanner('devin-composer-prompt')
      // Why: a cold start can hold silence past the quiet window before the composer
      // mounts (#465), so DECSET 2004 alone must not read as ready.
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(DEVIN_STARTUP)).toEqual({ ready: false, armQuietTimer: false })
    })

    it('is ready when the composer placeholder paints after bracketed paste', () => {
      const scanner = createDraftPasteReadyScanner('devin-composer-prompt')
      scanner.observe(DEVIN_STARTUP)
      expect(scanner.observe(`❭ ${DEVIN_PLACEHOLDER}`)).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })

    it('resolves from a single replayed buffer holding handshake, banner and composer', () => {
      const scanner = createDraftPasteReadyScanner('devin-composer-prompt')
      expect(scanner.observe(`${DEVIN_STARTUP}❭ ${DEVIN_PLACEHOLDER}`)).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })

    it('is ready on a narrow pane that truncates the placeholder with an ellipsis', () => {
      const scanner = createDraftPasteReadyScanner('devin-composer-prompt')
      scanner.observe(DEVIN_STARTUP)
      expect(scanner.observe('❭ Ask Devin to build features…')).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })

    it('detects the placeholder split across a chunk boundary', () => {
      const scanner = createDraftPasteReadyScanner('devin-composer-prompt')
      scanner.observe(DEVIN_STARTUP)
      expect(scanner.observe('❭ \x1b[38;2;124;124;124mAsk Devin to build feat')).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe('ures, fix bugs, or work on your code\x1b[0m')).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })
  })
  describe('trae-composer-prompt', () => {
    const TRAE_COMPOSER_FOOTER =
      'Workspace Edit (shift+tab to cycle) · ? for shortcuts · ← for agents'
    const TRAE_LOADING_COMPOSER =
      '\x1b[38;2;166;227;161m❯\x1b[39m Ask TRAE CLI to do anything'

    it('does not fire on the handshake, banner, or loading composer, and never arms a quiet window', () => {
      const scanner = createDraftPasteReadyScanner('trae-composer-prompt')
      // Why: the login shell emits DECSET 2004 and traecli paints `❯`/`Context …% left`
      // frames long before the composer footer exists — the #729 early-write bug.
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(TRAE_LOADING_COMPOSER)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe('Context 100% left · DeepSeek-V4.1-Flash high')).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })

    it('is ready when the composer footer prints the shift+tab hint after bracketed paste', () => {
      const scanner = createDraftPasteReadyScanner('trae-composer-prompt')
      scanner.observe(`${DECSET_BRACKETED_PASTE}${TRAE_LOADING_COMPOSER}`)
      expect(scanner.observe(TRAE_COMPOSER_FOOTER)).toEqual({
        ready: true,
        armQuietTimer: false
      })
    })

    it('ignores the hint when it precedes the bracketed-paste anchor', () => {
      const scanner = createDraftPasteReadyScanner('trae-composer-prompt')
      expect(scanner.observe(TRAE_COMPOSER_FOOTER)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe('composer repaint without the footer')).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })

    it('resolves from a single replayed buffer holding handshake and composer', () => {
      const scanner = createDraftPasteReadyScanner('trae-composer-prompt')
      expect(
        scanner.observe(`${DECSET_BRACKETED_PASTE}${TRAE_LOADING_COMPOSER}${TRAE_COMPOSER_FOOTER}`)
      ).toEqual({ ready: true, armQuietTimer: false })
    })

    it('detects the footer hint split across a chunk boundary', () => {
      const scanner = createDraftPasteReadyScanner('trae-composer-prompt')
      scanner.observe(DECSET_BRACKETED_PASTE)
      expect(scanner.observe('Workspace Edit (shift+')).toEqual({
        ready: false,
        armQuietTimer: false
      })
      expect(scanner.observe('tab to cycle)')).toEqual({ ready: true, armQuietTimer: false })
    })
  })
  describe('Windows ConPTY, which never forwards DECSET 2004', () => {
    // Why: measured on a remote Windows host (terminal-agent-paste-bracketing.test.ts) — the
    // agent's `\x1b[?2004h` is consumed by conhost and never reaches the client stream. Every
    // signal below is anchored on it, so on Windows readiness cannot resolve and delivery always
    // falls through to the caller's hard timeout and its blind process-ownership paste (#22479).
    const WINDOWS_OPENCODE_FRAME = `${HIDE_CURSOR}\x1b[2J\x1b[H opencode ${SHOW_CURSOR}`

    it('never reports opencode ready from show-cursor frames alone', () => {
      const scanner = createDraftPasteReadyScanner('render-cursor-after-bracketed-paste')
      for (let frame = 0; frame < 5; frame += 1) {
        expect(scanner.observe(WINDOWS_OPENCODE_FRAME)).toEqual({
          ready: false,
          armQuietTimer: false
        })
      }
    })

    it('never arms the default quiet window either', () => {
      const scanner = createDraftPasteReadyScanner('render-quiet-after-bracketed-paste')
      expect(scanner.observe(WINDOWS_OPENCODE_FRAME)).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })

    it('never reports the Codex composer glyph ready without its anchor', () => {
      const scanner = createDraftPasteReadyScanner('codex-composer-prompt')
      expect(scanner.observe(`${ALT_SCREEN_ENTER}${CODEX_PROMPT}`)).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })
  })

  describe('render-quiet-after-bracketed-paste (default)', () => {
    it('arms the quiet timer after bracketed paste and never reports a signal', () => {
      const scanner = createDraftPasteReadyScanner('render-quiet-after-bracketed-paste')
      expect(scanner.observe(DECSET_BRACKETED_PASTE)).toEqual({ ready: false, armQuietTimer: true })
      // Show-cursor is not a signal for the default path; it just keeps arming.
      expect(scanner.observe(SHOW_CURSOR)).toEqual({ ready: false, armQuietTimer: true })
    })

    it('does nothing until bracketed paste is enabled', () => {
      const scanner = createDraftPasteReadyScanner('render-quiet-after-bracketed-paste')
      expect(scanner.observe('pre-handshake output')).toEqual({
        ready: false,
        armQuietTimer: false
      })
    })
  })
})
