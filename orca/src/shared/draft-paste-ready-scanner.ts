import type { DraftPasteReadySignal } from './tui-agent-config'

// Why: agents enable bracketed paste (DECSET 2004) before their composer is
// actually mounted/focused. These markers let the scanner detect the real
// "input is ready" moment per agent instead of guessing from output silence.
const DECSET_BRACKETED_PASTE = '\x1b[?2004h'
const CODEX_COMPOSER_PROMPT = '›'
// Why: opencode emits the DECTCEM show-cursor only once the composer row is
// mounted and the text cursor is placed in it — a "composer ready" signal,
// analogous to Codex's prompt glyph. It fires ~2s after bracketed paste is
// enabled, so gating on it (instead of a quiet window) stops the paste from
// racing the composer mount under slow/noisy startup. mimo-code uses the same
// signal by parity; the quiet-window fallback covers any agent that differs.
const DECTCEM_SHOW_CURSOR = '\x1b[?25h'
// Why: grok's composer prompt glyph (U+276F), rendered once the input box
// mounts. It is also the default glyph of popular shell prompts (starship,
// pure), so it is anchored on the alternate-screen switch below — the shell
// prompt that precedes the launch command is always in the normal buffer.
// grok swaps it for `> ` on legacy Windows consoles, which is too generic to
// match; those fall back to the quiet window and the caller's hard timeout.
const GROK_COMPOSER_PROMPT = '❯'
// Why: ZCode's composer box top-left corner (U+256D), painted once the input box mounts.
// It is locale-independent — ZCode translates the placeholder and the mode label in the
// box title, but not the frame — and its modal dialogs draw SQUARE corners, so this glyph
// means the composer specifically. Anchored on the alternate-screen switch for the same
// reason as grok: a powerline shell prompt can also draw `╭`.
const ZCODE_COMPOSER_BOX_CORNER = '╭'
// Why: CodeBuddy paints a reverse-video caret cell in its composer row and never emits DECTCEM
// show-cursor. That cell is the only byte-level marker of an input row that can accept a paste;
// the banner and trust dialog paint no such cell (#220). The committed
// codebuddy-composer-ready.txt capture shows it first at byte 4586, after DECSET 2004 (byte 37)
// and the banner.
const CODEBUDDY_COMPOSER_CURSOR = '\x1b[7m \x1b[27m'
// Why: Devin's composer placeholder, painted between two rules once the input row mounts
// (devin-composer-ready.txt). Devin renders inline — no alternate-screen anchor exists —
// and a cold start (`devin acp` spawn, quota check) can stay silent past the quiet window,
// so like CodeBuddy this signal has no quiet fallback: the caller's hard timeout is the
// backstop. The sentence is long enough that scrollback quoting it is not a realistic
// false positive, and narrow panes truncate it with `…` only after "build features".
// The stable prefix, not the full sentence: narrow panes truncate after "build features".
const DEVIN_COMPOSER_PLACEHOLDER = 'Ask Devin to build features'
// Why: Trae's composer footer advertises `(shift+tab to cycle)` only once the fully painted
// composer row is up. The loading composer, banner and trust/MCP frames never print it, while
// `Context …% left` and `for agents` can appear in earlier MCP-boot repaints (#729). The hint is
// literal contiguous bytes in the traecli 0.209/0.212/0.213/0.228 captures.
const TRAE_COMPOSER_SHIFT_TAB_HINT = 'shift+tab'
const DECSET_ALT_SCREEN = '\x1b[?1049h'
const DECRST_ALT_SCREEN = '\x1b[?1049l'

type DraftPasteReadySignalSpec = {
  /** Bytes that must precede `marker` for it to count; null when there is no marker. */
  markerAnchor: string | null
  /** Bytes that revoke `markerAnchor` again, for anchors that describe a mode the agent can leave. */
  markerAnchorEnd: string | null
  /** Composer-ready marker, or null for signals that only use the quiet window. */
  marker: string | null
  /** Bytes that arm the quiet-window fallback, or null when the signal has none. */
  quietAnchor: string | null
}

const DRAFT_PASTE_READY_SIGNALS: Record<DraftPasteReadySignal, DraftPasteReadySignalSpec> = {
  'codex-composer-prompt': {
    markerAnchor: DECSET_BRACKETED_PASTE,
    markerAnchorEnd: null,
    marker: CODEX_COMPOSER_PROMPT,
    quietAnchor: null
  },
  'render-cursor-after-bracketed-paste': {
    markerAnchor: DECSET_BRACKETED_PASTE,
    markerAnchorEnd: null,
    marker: DECTCEM_SHOW_CURSOR,
    quietAnchor: null
  },
  'grok-composer-prompt': {
    markerAnchor: DECSET_ALT_SCREEN,
    // Why: leaving the alternate screen hands the terminal back to the shell, whose
    // prompt may be `❯`. Without revoking the anchor, a grok that entered the alt
    // screen and then died — or a pager run from the user's shell rc before grok even
    // launched — would leave the glyph armed forever and paste into the shell.
    markerAnchorEnd: DECRST_ALT_SCREEN,
    marker: GROK_COMPOSER_PROMPT,
    // Why: the quiet window stays on DECSET 2004, independent of the alt-screen
    // marker anchor. grok can be configured to render inline (`--no-alt-screen`,
    // `[ui] screen_mode = "minimal"`), where 1049h never arrives — anchoring the
    // fallback there too would leave the draft with no delivery path at all, and
    // the main-process caller drops the draft when readiness never resolves.
    quietAnchor: DECSET_BRACKETED_PASTE
  },
  // Why: DSH-TUI draws the same U+276F composer glyph inside the alternate screen, and
  // animates its intro continuously behind it, so it needs grok's marker-plus-quiet shape
  // rather than the default quiet window. Its own entry (not grok's) so the two agents'
  // evidence — and any future divergence — stay separable.
  'dsh-composer-prompt': {
    markerAnchor: DECSET_ALT_SCREEN,
    markerAnchorEnd: DECRST_ALT_SCREEN,
    marker: GROK_COMPOSER_PROMPT,
    quietAnchor: DECSET_BRACKETED_PASTE
  },
  'zcode-composer-prompt': {
    markerAnchor: DECSET_ALT_SCREEN,
    markerAnchorEnd: DECRST_ALT_SCREEN,
    marker: ZCODE_COMPOSER_BOX_CORNER,
    // Why: ZCode animates its ASCII banner forever, so the quiet window never settles on
    // its own — but keep it armed as the floor for a build that renders inline and never
    // switches to the alternate screen, where the marker anchor would never arm.
    quietAnchor: DECSET_BRACKETED_PASTE
  },
  // Why: CodeBuddy emits DECSET 2004 with its banner, but the composer mounts much later, and the
  // login shell emits 2004 too. There is no quiet window: anchoring one on 2004 is exactly the
  // bug this signal replaces (#220), because silence after the shell's handshake looks ready.
  // Delivery waits for the composer caret, bounded by the caller's hard timeout: the renderer
  // path then falls back to a best-effort process-ownership paste, while the startup-draft path
  // reports the timeout instead of pasting.
  'codebuddy-composer-prompt': {
    markerAnchor: DECSET_BRACKETED_PASTE,
    markerAnchorEnd: null,
    marker: CODEBUDDY_COMPOSER_CURSOR,
    quietAnchor: null
  },
  'devin-composer-prompt': {
    markerAnchor: DECSET_BRACKETED_PASTE,
    markerAnchorEnd: null,
    marker: DEVIN_COMPOSER_PLACEHOLDER,
    quietAnchor: null
  },
  // Why: like CodeBuddy/Devin there is no quiet window — the shell emits DECSET 2004 before
  // traecli's composer exists, so silence after the handshake is exactly the early-write bug.
  'trae-composer-prompt': {
    markerAnchor: DECSET_BRACKETED_PASTE,
    markerAnchorEnd: null,
    marker: TRAE_COMPOSER_SHIFT_TAB_HINT,
    quietAnchor: null
  },
  'render-quiet-after-bracketed-paste': {
    markerAnchor: null,
    markerAnchorEnd: null,
    marker: null,
    quietAnchor: DECSET_BRACKETED_PASTE
  }
}

/** Longest anchor sequence minus one — the carry needed to rejoin one split across chunks. */
const ANCHOR_CARRY_CHARS = 7

export type DraftPasteReadyScanResult = {
  /** The agent-specific ready signal fired — caller should deliver the paste now. */
  ready: boolean
  /** Caller should (re)arm the quiet-window fallback timer for this chunk. */
  armQuietTimer: boolean
}

/**
 * Pure, incremental scanner shared by the renderer and main-process draft-paste
 * readiness waiters so the two delivery paths (desktop-local vs runtime/SSH/
 * remote) cannot drift. It only parses the PTY byte stream; timers, the PTY
 * subscription, and resolution stay with each caller because their transports
 * and return types differ.
 *
 * Per agent signal:
 *   - `codex-composer-prompt`: ready when the `›` glyph renders after DECSET
 *     2004, or when DECSET follows a glyph rendered while Codex owns the
 *     alternate screen; never arms the quiet window.
 *   - `render-cursor-after-bracketed-paste`: ready when DECTCEM show-cursor
 *     (`\x1b[?25h`) renders after DECSET 2004. Like Codex it does NOT arm the
 *     quiet window: opencode stays silent for ~1.5-2s between enabling
 *     bracketed paste and mounting its composer, so a quiet window would fire
 *     during that gap and pre-empt the marker. opencode re-emits show-cursor on
 *     every render frame once mounted, so the marker is effectively guaranteed;
 *     the caller's hard timeout is the backstop if it never appears.
 *   - `grok-composer-prompt`: ready when grok's `❯` glyph renders after the
 *     alternate-screen switch (`\x1b[?1049h`). grok shimmers its startup logo
 *     until the session opens, so the quiet window alone never settles and the
 *     draft waited out the full hard timeout (~8s). The glyph is anchored on the
 *     alt-screen switch rather than DECSET 2004 because the shell that runs the
 *     launch command emits 2004 too and its own prompt may be `❯` (starship,
 *     pure) — anchoring there could paste into the shell. This is the only
 *     signal with both a marker and a quiet window, and they use DIFFERENT
 *     anchors: grok can render inline (`--no-alt-screen`, `[ui] screen_mode =
 *     "minimal"`) and on legacy Windows consoles draws `> ` instead of `❯`, so
 *     the marker is best-effort and the 2004-anchored quiet window is the floor
 *     that keeps those launches on the pre-existing delivery path. The alt-screen
 *     anchor is revoked on `\x1b[?1049l`: leaving it hands the terminal back to
 *     the shell, so a glyph after that is the shell's prompt, not grok's composer.
 *   - `dsh-composer-prompt`: the grok shape applied to DSH-TUI, whose composer draws the
 *     same `❯` inside the alternate screen. The committed
 *     `dsh-tui-ready-no-key.txt` transcript is the evidence: DECSET 2004 at byte 6,
 *     `\x1b[?1049h` at byte 40, and the first `❯` at byte 5910.
 *   - `zcode-composer-prompt`: ready when ZCode's composer box corner (`╭`) renders
 *     after the alternate-screen switch. ZCode repaints its animated ASCII banner
 *     indefinitely — the captured transcript is still repainting 30s after the composer
 *     mounted — so the quiet window alone never settles and a launch draft would wait out
 *     the whole hard timeout, exactly as grok did. Same alt-screen anchoring and
 *     revocation as grok, because a powerline shell prompt can draw `╭` too.
 *   - `codebuddy-composer-prompt`: ready when CodeBuddy paints the reverse-video caret cell
 *     (`\x1b[7m \x1b[27m`) in its composer after DECSET 2004. It draws no DECTCEM
 *     show-cursor, and its banner arrives before the composer, so neither 2004 nor the banner
 *     may stand in for readiness. No quiet window: the shell's own 2004 would arm it before
 *     the composer mounts, which is the early-write bug this signal fixes (#220).
 *   - `devin-composer-prompt`: ready when Devin's composer placeholder sentence renders
 *     after DECSET 2004. Devin enables bracketed paste before its composer mounts and a
 *     cold start can hold silence past the quiet window, so — like CodeBuddy — there is
 *     no quiet fallback; the hard timeout is the backstop.
 *   - `trae-composer-prompt`: ready when Trae's composer footer prints its `shift+tab`
 *     cycle hint after DECSET 2004. The login shell and early traecli emit 2004 before the
 *     composer exists, and MCP-boot repaints can show `Context …% left` early, so the marker
 *     is the footer hint only; no quiet fallback.
 *   - `render-quiet-after-bracketed-paste` (default): no signal marker; arms the
 *     quiet window once DECSET 2004 is seen.
 *
 * A 512-byte ring (`recent` / `postAnchorRecent`) covers escape sequences
 * split across chunk boundaries without retaining terminal scrollback.
 */
export function createDraftPasteReadyScanner(readySignal: DraftPasteReadySignal): {
  observe: (data: string) => DraftPasteReadyScanResult
} {
  let recent = ''
  let postAnchorRecent = ''
  let anchorCarry = ''
  let codexCarry = ''
  let sawMarkerAnchor = false
  let sawQuietAnchor = false
  let codexAltScreen = false
  let sawCodexPromptInAltScreen = false

  const {
    markerAnchor,
    markerAnchorEnd,
    marker: signalMarker,
    quietAnchor
  } = DRAFT_PASTE_READY_SIGNALS[readySignal]

  /**
   * Why: an anchor the agent can leave (the alternate screen) has to be tracked in
   * stream ORDER, not as "seen once". Walk the chunk segment by segment so a marker
   * only counts while the anchor is actually held, and re-entering re-arms it.
   * Only reachable for signals that define `markerAnchorEnd`.
   */
  const scanRevocableAnchorSegments = (window: string, anchor: string, end: string): boolean => {
    let cursor = 0
    while (cursor < window.length) {
      if (!sawMarkerAnchor) {
        const enterIndex = window.indexOf(anchor, cursor)
        if (enterIndex === -1) {
          return false
        }
        sawMarkerAnchor = true
        postAnchorRecent = ''
        cursor = enterIndex + anchor.length
        continue
      }
      const leaveIndex = window.indexOf(end, cursor)
      const segment = leaveIndex === -1 ? window.slice(cursor) : window.slice(cursor, leaveIndex)
      if ((postAnchorRecent + segment).includes(signalMarker ?? '')) {
        return true
      }
      if (leaveIndex === -1) {
        postAnchorRecent = (postAnchorRecent + segment).slice(-512)
        return false
      }
      sawMarkerAnchor = false
      postAnchorRecent = ''
      cursor = leaveIndex + end.length
    }
    return false
  }

  const scanCodexPreAnchorPrompt = (data: string): void => {
    const window = codexCarry + data
    codexCarry = window.slice(-ANCHOR_CARRY_CHARS)
    let cursor = 0
    while (cursor < window.length) {
      const enterIndex = window.indexOf(DECSET_ALT_SCREEN, cursor)
      const leaveIndex = window.indexOf(DECRST_ALT_SCREEN, cursor)
      const promptIndex = window.indexOf(CODEX_COMPOSER_PROMPT, cursor)
      const nextIndex = Math.min(
        ...[enterIndex, leaveIndex, promptIndex].filter((index) => index !== -1)
      )
      if (!Number.isFinite(nextIndex)) {
        return
      }
      if (nextIndex === enterIndex) {
        codexAltScreen = true
        sawCodexPromptInAltScreen = false
        cursor = nextIndex + DECSET_ALT_SCREEN.length
      } else if (nextIndex === leaveIndex) {
        codexAltScreen = false
        sawCodexPromptInAltScreen = false
        cursor = nextIndex + DECRST_ALT_SCREEN.length
      } else {
        if (codexAltScreen) {
          sawCodexPromptInAltScreen = true
        }
        cursor = nextIndex + CODEX_COMPOSER_PROMPT.length
      }
    }
  }

  return {
    observe(data: string): DraftPasteReadyScanResult {
      const combined = recent + data
      recent = combined.slice(-512)
      if (!sawQuietAnchor && quietAnchor !== null && combined.includes(quietAnchor)) {
        sawQuietAnchor = true
      }
      if (readySignal === 'codex-composer-prompt' && !sawMarkerAnchor) {
        scanCodexPreAnchorPrompt(data)
      }
      if (signalMarker !== null && markerAnchor !== null) {
        if (markerAnchorEnd !== null) {
          // Why: carry only the bytes an anchor could straddle, so already-scanned
          // output is never re-walked into a second enter/leave transition.
          const window = anchorCarry + data
          anchorCarry = window.slice(-ANCHOR_CARRY_CHARS)
          if (scanRevocableAnchorSegments(window, markerAnchor, markerAnchorEnd)) {
            return { ready: true, armQuietTimer: false }
          }
        } else if (!sawMarkerAnchor) {
          const anchorIndex = combined.indexOf(markerAnchor)
          if (anchorIndex !== -1) {
            sawMarkerAnchor = true
            if (readySignal === 'codex-composer-prompt' && sawCodexPromptInAltScreen) {
              return { ready: true, armQuietTimer: false }
            }
            const postAnchorChunk = combined.slice(anchorIndex + markerAnchor.length)
            if (postAnchorChunk.includes(signalMarker)) {
              return { ready: true, armQuietTimer: false }
            }
            postAnchorRecent = postAnchorChunk.slice(-512)
          }
        } else {
          if (data.includes(signalMarker) || (postAnchorRecent + data).includes(signalMarker)) {
            return { ready: true, armQuietTimer: false }
          }
          postAnchorRecent = (postAnchorRecent + data).slice(-512)
        }
      }
      // Why: the Codex glyph and opencode show-cursor signals must NOT arm the
      // quiet window (they carry no quiet anchor). opencode goes silent for
      // ~1.5-2s between enabling bracketed paste and mounting its composer, so a
      // quiet window would fire during that gap — before the composer exists —
      // and pre-empt the marker. Those signals wait for their marker, bounded
      // only by the caller's hard timeout (and its best-effort
      // process-ownership paste after that).
      return { ready: false, armQuietTimer: sawQuietAnchor }
    }
  }
}
