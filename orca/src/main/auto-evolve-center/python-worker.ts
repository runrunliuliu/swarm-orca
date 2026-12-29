import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawnProcess } from '../../shared/child-process/run-process'
import { forceTerminateProcessTree } from '../../shared/child-process/process-tree-termination'

/**
 * Persistent `auto_evolve_center.py --serve-stdio` worker (#651).
 *
 * One python3 spawn amortized across requests: NDJSON in, one JSON response
 * line out, strictly serialized. The caller owns request ordering; the worker
 * still chains round-trips defensively. All per-request inputs (state dirs,
 * trusted args, diagnostics sidecar) travel in the envelope so the child never
 * depends on mutated process env.
 */

export const AUTO_EVOLVE_CENTER_WORKER_IDLE_TTL_MS = 60_000
const STDERR_TAIL_CHARS = 4_000
const IDLE_EOF_GRACE_MS = 2_000
const MAX_LINE_BYTES = 8 * 1024 * 1024

export class AutoEvolveCenterUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AutoEvolveCenterUnsupportedError'
  }
}

export class AutoEvolveCenterWorkerExitError extends Error {
  constructor(
    message: string,
    readonly stderrTail: string
  ) {
    super(message)
    this.name = 'AutoEvolveCenterWorkerExitError'
  }
}

type PendingRequest = {
  resolve: (response: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function envFingerprint(env: NodeJS.ProcessEnv): string {
  return JSON.stringify(
    Object.keys(env)
      .sort()
      .map((key) => [key, env[key]])
  )
}

export class AutoEvolveCenterPythonWorker {
  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutBuffer = ''
  private stderrTail = ''
  private stderrClosed = false
  private exited: { code: number | null; signal: NodeJS.Signals | null } | null = null
  private pending: PendingRequest | null = null
  private chain: Promise<void> = Promise.resolve()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private spawnCount = 0

  constructor(
    private readonly opts: {
      scriptPath: string
      env: NodeJS.ProcessEnv
      timeoutMs: number
      idleTtlMs?: number
    }
  ) {}

  /** Round-trip one envelope; resolves the parsed response line. */
  request(envelope: unknown): Promise<unknown> {
    const run = this.chain.then(() => this.roundTrip(envelope))
    this.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get spawns(): number {
    return this.spawnCount
  }

  dispose(): void {
    this.disposed = true
    this.clearIdleTimer()
    const child = this.child
    this.child = null
    this.failPending(new Error('auto_evolve_center worker disposed'))
    if (child) {
      child.stdin.end()
      const force = setTimeout(() => void forceTerminateProcessTree(child), IDLE_EOF_GRACE_MS)
      force.unref()
      child.once('exit', () => clearTimeout(force))
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) {
      return this.child
    }
    if (this.disposed) {
      throw new Error('auto_evolve_center worker disposed')
    }
    const child = spawnProcess({
      program: 'python3',
      args: ['-B', this.opts.scriptPath, '--serve-stdio'],
      env: this.opts.env
    })
    this.spawnCount += 1
    this.stderrTail = ''
    this.stderrClosed = false
    this.exited = null
    this.stdoutBuffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS)
    })
    child.stderr.on('close', () => {
      this.stderrClosed = true
      this.maybeRejectExited()
    })
    child.stdin.on('error', () => undefined)
    child.stdout.on('error', () => this.onChildLost('stdout error'))
    child.stderr.on('error', () => undefined)
    child.on('error', () => this.onChildLost('spawn error'))
    child.on('exit', (code, signal) => this.onChildExit(code, signal))
    this.child = child
    return child
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk
    if (this.stdoutBuffer.length > MAX_LINE_BYTES && !this.stdoutBuffer.includes('\n')) {
      this.onChildLost('response line exceeded buffer bound')
      return
    }
    let newline = this.stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline)
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
      this.dispatchLine(line)
      newline = this.stdoutBuffer.indexOf('\n')
    }
  }

  private dispatchLine(line: string): void {
    const pending = this.pending
    if (!pending) {
      // Unsolicited output means the protocol is broken; drop the worker.
      this.onChildLost('unsolicited worker output')
      return
    }
    let response: unknown
    try {
      response = JSON.parse(line)
    } catch {
      this.onChildLost('malformed worker response')
      return
    }
    this.pending = null
    clearTimeout(pending.timer)
    pending.resolve(response)
    this.armIdleTimer()
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    const ttl = this.opts.idleTtlMs ?? AUTO_EVOLVE_CENTER_WORKER_IDLE_TTL_MS
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      const child = this.child
      this.child = null
      if (!child) {
        return
      }
      child.stdin.end()
      const force = setTimeout(() => void forceTerminateProcessTree(child), IDLE_EOF_GRACE_MS)
      force.unref()
      child.once('exit', () => clearTimeout(force))
    }, ttl)
    this.idleTimer.unref()
  }

  private roundTrip(envelope: unknown): Promise<unknown> {
    const child = this.ensureChild()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null
        void forceTerminateProcessTree(child).finally(() => {
          this.child = null
          reject(new Error('auto_evolve_center worker timed out'))
        })
      }, this.opts.timeoutMs)
      timer.unref()
      this.pending = { resolve, reject, timer }
      try {
        child.stdin.write(`${JSON.stringify(envelope)}\n`)
      } catch (error) {
        this.pending = null
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child === null) {
      return
    }
    this.child = null
    this.exited = { code, signal }
    this.clearIdleTimer()
    this.maybeRejectExited()
  }

  // stderr 'data' can still be in flight when 'exit' fires; hold the pending
  // rejection until the stream closes so argparse diagnostics are captured.
  private maybeRejectExited(): void {
    const exited = this.exited
    if (!exited || this.pending === null || !this.stderrClosed) {
      return
    }
    this.exited = null
    this.failPending(
      new AutoEvolveCenterWorkerExitError(
        `auto_evolve_center worker exited (code ${exited.code ?? exited.signal ?? 'unknown'})`,
        this.stderrTail
      )
    )
  }

  private onChildLost(reason: string): void {
    const child = this.child
    this.child = null
    this.failPending(new Error(`auto_evolve_center worker lost: ${reason}`))
    if (child) {
      void forceTerminateProcessTree(child)
    }
  }

  private failPending(error: Error): void {
    const pending = this.pending
    this.pending = null
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }
}

/** Fingerprint used to decide whether a cached worker still matches the env. */
export function autoEvolveCenterWorkerEnvKey(env: NodeJS.ProcessEnv): string {
  return envFingerprint(env)
}

/** True when the deployed script predates `--serve-stdio` (argparse refusal). */
export function isAutoEvolveCenterWorkerUnsupported(
  error: unknown
): error is AutoEvolveCenterWorkerExitError {
  return (
    error instanceof AutoEvolveCenterWorkerExitError &&
    /unrecognized arguments|invalid choice|no such option/i.test(error.stderrTail)
  )
}
