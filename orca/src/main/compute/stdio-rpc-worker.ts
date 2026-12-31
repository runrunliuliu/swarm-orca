import { spawnProcess } from '../../shared/child-process/run-process'
import type {
  ComputeAction,
  ComputeActionParams,
  ComputeErrorDetail,
  ComputeProviderResponse
} from '../../shared/compute-types'
import type { ComputeProviderEntry } from './provider-registry'
import type { ComputeTransport, TransportCallOptions } from './provider-transport'
import {
  excerpt,
  isRecord,
  normalizeStdioRpcResult,
  type ComputeStdioRpcEvent,
  type StdioRpcEventListener,
  type StdioRpcWorkerOptions
} from './stdio-rpc-protocol'
import { StdioRpcPendingTable } from './stdio-rpc-pending'
import { StdioRpcIdleShutdown } from './stdio-rpc-idle-shutdown'

/**
 * Persistent `stdio-rpc` transport: one lazily spawned child per provider runs
 * the manifest's `serveCommand` and speaks newline-delimited JSON-RPC 2.0.
 * Requests multiplex over the single stdin/stdout pair by id; provider
 * `event` notifications are fanned out to listeners. The child exits on
 * `idleShutdownSeconds` of silence (the provider may also self-exit) and is
 * respawned on the next call after a crash — callers never see a dead worker.
 * Wire types live in `stdio-rpc-protocol.ts`, request bookkeeping in
 * `stdio-rpc-pending.ts`, and the idle timer in `stdio-rpc-idle-shutdown.ts`.
 */

const STDERR_TAIL_BYTES = 4 * 1024
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000
const CLOSE_WAIT_MS = 2_000

export class StdioRpcWorker implements ComputeTransport {
  readonly kind = 'stdio-rpc' as const
  private child: ReturnType<typeof spawnProcess> | null = null
  private readonly pending = new StdioRpcPendingTable()
  private nextId = 1
  private stdoutBuffer = ''
  private stderrTail = ''
  private spawnFailed = false
  private readonly listeners = new Set<StdioRpcEventListener>()
  private disposed = false
  private readonly idle: StdioRpcIdleShutdown

  constructor(private readonly options: StdioRpcWorkerOptions) {
    if (options.onEvent) {
      this.listeners.add(options.onEvent)
    }
    this.idle = new StdioRpcIdleShutdown({
      idleShutdownMs: options.idleShutdownMs,
      hasLiveTarget: () => this.child !== null,
      isBusy: () => this.disposed || this.pending.size > 0,
      onIdle: () => this.shutdownIdleChild()
    })
  }

  onEvent(listener: StdioRpcEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private get entry(): ComputeProviderEntry {
    return this.options.entry
  }

  private spawn(): void {
    const { entry } = this.options
    const argv = entry.manifest.serveCommand ?? entry.manifest.command
    const spawnImpl = this.options.spawn ?? spawnProcess
    const child = spawnImpl({
      program: argv[0],
      args: argv.slice(1),
      cwd: entry.dir
    })
    this.child = child
    this.stdoutBuffer = ''
    this.stderrTail = ''
    child.stdout.setEncoding('utf-8')
    child.stderr.setEncoding('utf-8')
    // A dead child's stdin can EPIPE on write; swallow it — pending requests
    // already resolve through 'exit'/'close'.
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk))
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = excerpt(this.stderrTail + chunk, STDERR_TAIL_BYTES)
    })
    child.on('error', (error) => {
      // Spawn failures (ENOENT etc.) surface as 'error'+'close', never 'exit'.
      this.spawnFailed = true
      this.onChildGone(child, `spawn error: ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      this.onChildGone(child, `exited code=${code ?? 'null'} signal=${signal ?? 'null'}`)
    })
    child.on('close', () => this.onChildGone(child, 'closed'))
    this.idle.noteActivity()
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk
    let index = this.stdoutBuffer.indexOf('\n')
    while (index !== -1) {
      const line = this.stdoutBuffer.slice(0, index)
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1)
      if (line.trim()) {
        this.onLine(line)
      }
      index = this.stdoutBuffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(message)) {
      return
    }
    // Provider event notifications carry no id and fan out to listeners.
    if (message.method === 'event' && isRecord(message.params)) {
      const params = message.params
      if (typeof params.type === 'string') {
        const event = { ...params, type: params.type } as ComputeStdioRpcEvent
        for (const listener of this.listeners) {
          try {
            listener(event)
          } catch {
            // A listener must never take the transport down.
          }
        }
      }
      return
    }
    const id = message.id
    if (typeof id !== 'number') {
      return
    }
    // A completed response counts as activity so idleShutdownMs measures
    // silence after the last exchange, not from request start.
    this.idle.noteActivity()
    if (isRecord(message.error)) {
      const error = message.error
      this.pending.fulfill(id, {
        ok: false,
        error: {
          code: 'UPSTREAM_ERROR',
          message: typeof error.message === 'string' ? error.message : 'provider rpc error',
          ...(isRecord(error.data) && typeof error.data.code === 'string'
            ? { code: error.data.code as ComputeErrorDetail['code'] }
            : {})
        }
      })
      return
    }
    this.pending.fulfill(id, normalizeStdioRpcResult(message.result))
  }

  private onChildGone(child: ReturnType<typeof spawnProcess>, reason: string): void {
    child.stdout.removeAllListeners('data')
    child.stderr.removeAllListeners('data')
    // 'exit'/'close'/'error' can arrive stale after a respawn; only the live
    // child may retire pending requests.
    if (this.child !== child) {
      return
    }
    this.child = null
    this.stdoutBuffer = ''
    this.pending.failAll({
      ok: false,
      error: {
        code: 'PROVIDER_UNAVAILABLE',
        message: `provider '${this.entry.id}' stdio-rpc worker ${reason}; it will be respawned on the next call`,
        retryable: true
      }
    })
    this.idle.reschedule()
  }

  private shutdownIdleChild(): void {
    const child = this.child
    if (!child) {
      return
    }
    this.child = null
    child.kill()
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
  }

  async call(
    action: ComputeAction,
    params: ComputeActionParams,
    options: TransportCallOptions = {}
  ): Promise<ComputeProviderResponse> {
    if (this.disposed) {
      return {
        ok: false,
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: `provider '${this.entry.id}' stdio-rpc worker is disposed`
        }
      }
    }
    this.idle.noteActivity()
    this.spawnFailed = false
    if (!this.child) {
      try {
        this.spawn()
      } catch (error) {
        this.spawnFailed = true
        return {
          ok: false,
          error: {
            code: 'PROVIDER_UNAVAILABLE',
            message: `failed to start provider '${this.entry.id}' serveCommand: ${error instanceof Error ? error.message : String(error)}`,
            retryable: true
          }
        }
      }
    }
    const child = this.child
    if (!child) {
      return {
        ok: false,
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: `provider '${this.entry.id}' stdio-rpc worker failed to start`,
          retryable: true
        }
      }
    }
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    return new Promise<ComputeProviderResponse>((resolve) => {
      this.pending.register(id, {
        resolve,
        timeoutMs,
        signal: options.signal,
        timeoutResponse: {
          ok: false,
          error: {
            code: 'TIMEOUT',
            message: `provider '${this.entry.id}' ${action} timed out after ${timeoutMs}ms`,
            retryable: true
          }
        },
        abortResponse: {
          ok: false,
          error: {
            code: 'PROVIDER_UNAVAILABLE',
            message: `provider '${this.entry.id}' ${action} aborted by caller`,
            retryable: true
          }
        }
      })
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: action, params })}\n`)
      } catch (error) {
        this.pending.fulfill(id, {
          ok: false,
          error: {
            code: 'PROVIDER_UNAVAILABLE',
            message: `failed to write to provider '${this.entry.id}' worker: ${error instanceof Error ? error.message : String(error)}`,
            retryable: true
          }
        })
      }
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.idle.stop()
    const child = this.child
    this.child = null
    this.pending.failAll({
      ok: false,
      error: {
        code: 'PROVIDER_UNAVAILABLE',
        message: `provider '${this.entry.id}' stdio-rpc worker disposed`
      }
    })
    if (!child) {
      return
    }
    child.stdin.destroy()
    child.kill()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve()
      }, CLOSE_WAIT_MS)
      timer.unref?.()
      child.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /** Diagnostics for tests and error reports; never includes secrets. */
  get stderrExcerpt(): string {
    return this.stderrTail
  }

  /** True when the most recent failure was the serveCommand failing to spawn. */
  get lastFailureWasSpawn(): boolean {
    return this.spawnFailed
  }
}
