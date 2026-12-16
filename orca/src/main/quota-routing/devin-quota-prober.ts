import type * as NodePty from 'node-pty'
import { buildConfiguredProxyEnv, type NetworkProxySettings } from '../../shared/network-proxy'
import { resolveCliCommand, withCliRuntimeOnPath } from '../../shared/node-cli-command-resolution'
import {
  cleanupHiddenRateLimitPty,
  registerHiddenRateLimitPty
} from '../rate-limits/hidden-pty-cleanup'
import { resolveHiddenRateLimitPtyCwd } from '../rate-limits/hidden-rate-limit-pty-cwd'
import {
  devinUsageBannerSeen,
  parseDevinUsageOutput,
  stripPtyAnsiEscapes,
  type DevinObservedWindows
} from './devin-usage-banner-parser'

// Active Devin quota probe (issue #310): the passive PTY observation path
// stalled because banner evidence is summary-rank and `/usage` panels only
// appear when a user types them. This spawns a hidden PTY running `devin`,
// waits for the startup banner, sends `/usage`, parses the panel, and kills
// the process — first-party evidence written back as explicit windows.
// Measured end-to-end: ~10s to banner, panel rows within ~2s of `/usage`.

const BANNER_FALLBACK_SEND_MS = 20_000
const USAGE_CONFIRM_MS = 800
const PANEL_WAIT_MS = 15_000
const PANEL_SETTLE_MS = 1_500
const PTY_TIMEOUT_MS = 45_000
const MAX_OUTPUT_LENGTH = 100_000

function panelComplete(windows: DevinObservedWindows | null): boolean {
  return windows?.primaryWindow !== undefined && windows.secondaryWindow?.provenance === 'explicit'
}

export async function probeDevinQuotaWindows(options?: {
  signal?: AbortSignal
  userDataPath?: string | null
  networkProxySettings?: NetworkProxySettings | null
}): Promise<DevinObservedWindows | null> {
  if (options?.signal?.aborted) {
    return null
  }
  const pty = await import('node-pty')
  if (options?.signal?.aborted) {
    return null
  }

  return new Promise<DevinObservedWindows | null>((resolve) => {
    let output = ''
    let resolved = false
    let sentUsage = false
    let bannerFallbackTimer: ReturnType<typeof setTimeout> | null = null
    let usageConfirmTimer: ReturnType<typeof setTimeout> | null = null
    let panelWaitTimer: ReturnType<typeof setTimeout> | null = null
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    let timeout: ReturnType<typeof setTimeout> | null = null

    const devinCommand = resolveCliCommand('devin')
    const isWin32 = process.platform === 'win32'
    const spawnEnv = {
      ...process.env,
      TERM: 'xterm-256color',
      ...buildConfiguredProxyEnv(options?.networkProxySettings ?? null)
    }
    const spawnFile = isWin32 ? 'cmd.exe' : devinCommand
    // Why: the probe cwd is our own bounded temp dir; without this devin blocks
    // on a workspace-trust prompt and the banner never paints.
    const trustFlag = '--respect-workspace-trust=false'
    const spawnArgs = isWin32 ? ['/c', `"${devinCommand}" ${trustFlag}`] : [trustFlag]

    let term: NodePty.IPty
    const termDisposables: { dispose: () => void }[] = []
    try {
      term = pty.spawn(spawnFile, spawnArgs, {
        name: 'xterm-256color',
        cols: 120,
        rows: 40,
        // Why: hidden probe PTYs must not inherit the process cwd (e.g. / or a
        // drive root), which can trigger unbounded file discovery.
        cwd: resolveHiddenRateLimitPtyCwd({ userDataPath: options?.userDataPath }),
        env: withCliRuntimeOnPath(devinCommand, spawnEnv)
      })
    } catch {
      resolve(null)
      return
    }
    termDisposables.push(registerHiddenRateLimitPty(term))
    // Why: hosts that exit without a service stop hook (orcad teardown, crash)
    // must not orphan the devin TUI; 'exit' is the last synchronous chance.
    const killOnProcessExit = (): void => {
      try {
        term.kill()
      } catch {
        /* already exited */
      }
    }
    process.once('exit', killOnProcessExit)
    termDisposables.push({ dispose: () => process.removeListener('exit', killOnProcessExit) })

    const clearTimers = (): void => {
      for (const timer of [
        bannerFallbackTimer,
        usageConfirmTimer,
        panelWaitTimer,
        settleTimer,
        timeout
      ]) {
        if (timer !== null) {
          clearTimeout(timer)
        }
      }
      bannerFallbackTimer = usageConfirmTimer = panelWaitTimer = settleTimer = timeout = null
    }

    function finalize(): void {
      if (resolved) {
        return
      }
      resolved = true
      clearTimers()
      cleanupHiddenRateLimitPty(term, termDisposables, { kill: true })
      const parsed = parseDevinUsageOutput(stripPtyAnsiEscapes(output), Date.now())
      resolve(parsed ?? null)
    }

    function settleAborted(): void {
      if (resolved) {
        return
      }
      resolved = true
      clearTimers()
      cleanupHiddenRateLimitPty(term, termDisposables, { kill: true })
      resolve(null)
    }

    if (options?.signal) {
      if (options.signal.aborted) {
        settleAborted()
        return
      }
      options.signal.addEventListener('abort', settleAborted, { once: true })
      termDisposables.push({
        dispose: () => options.signal?.removeEventListener('abort', settleAborted)
      })
    }

    const sendUsage = (): void => {
      if (resolved || sentUsage) {
        return
      }
      sentUsage = true
      // Why two writes: devin's `/usage` opens an autocomplete palette that a
      // bundled '/usage\r' cannot confirm — the CR lands before the palette
      // exists. Type the command, then press Enter once it has rendered.
      term.write('/usage')
      usageConfirmTimer = setTimeout(() => {
        usageConfirmTimer = null
        if (!resolved) {
          term.write('\r')
        }
        // Why: a slow or partial panel still yields whatever rows rendered by
        // the deadline; an explicit-only success settles earlier via onData.
        panelWaitTimer = setTimeout(finalize, PANEL_WAIT_MS)
      }, USAGE_CONFIRM_MS)
    }

    timeout = setTimeout(finalize, PTY_TIMEOUT_MS)
    bannerFallbackTimer = setTimeout(sendUsage, BANNER_FALLBACK_SEND_MS)

    const onDataDisposable = term.onData((data) => {
      output += data
      if (output.length > MAX_OUTPUT_LENGTH) {
        output = output.slice(-MAX_OUTPUT_LENGTH)
      }
      const clean = stripPtyAnsiEscapes(output)
      if (!sentUsage && devinUsageBannerSeen(clean)) {
        if (bannerFallbackTimer !== null) {
          clearTimeout(bannerFallbackTimer)
          bannerFallbackTimer = null
        }
        sendUsage()
        return
      }
      if (!sentUsage || settleTimer !== null) {
        return
      }
      if (panelComplete(parseDevinUsageOutput(clean))) {
        settleTimer = setTimeout(finalize, PANEL_SETTLE_MS)
      }
    })
    if (onDataDisposable) {
      termDisposables.push(onDataDisposable)
    }

    const onExitDisposable = term.onExit(() => {
      cleanupHiddenRateLimitPty(term, termDisposables, { kill: false })
      clearTimers()
      if (!resolved) {
        resolved = true
        const parsed = parseDevinUsageOutput(stripPtyAnsiEscapes(output), Date.now())
        resolve(parsed ?? null)
      }
    })
    if (onExitDisposable) {
      termDisposables.push(onExitDisposable)
    }
  })
}
