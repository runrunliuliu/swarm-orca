import { isAbsolute, resolve } from 'node:path'
import { runProcess } from '../../shared/child-process/run-process'
import type {
  ComputeAction,
  ComputeActionParams,
  ComputeErrorCode,
  ComputeProviderManifest,
  ComputeProviderResponse
} from '../../shared/compute-types'
import type { ComputeProviderEntry } from './provider-registry'
import { StdioRpcWorker } from './stdio-rpc-worker'

/**
 * Transport boundary between ComputeService and a provider plugin.
 * `oneshot` spawns `<command> <action> --json` per call; `stdio-rpc` keeps one
 * persistent `serveCommand` child per provider (see stdio-rpc-worker.ts).
 */
export type ComputeTransport = {
  readonly kind: 'oneshot' | 'stdio-rpc'
  call(action: ComputeAction, params: ComputeActionParams, options?: TransportCallOptions): Promise<ComputeProviderResponse>
  /** Persistent transports release their child here; oneshot has nothing to free. */
  dispose?(): Promise<void>
}

export type TransportCallOptions = {
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
}

/** `up`/`sync`/`pull` can run for minutes; 30s default would kill them. */
export const DEFAULT_ONESHOT_TIMEOUT_MS = 10 * 60_000
const STDERR_EXCERPT_BYTES = 4 * 1024

function excerpt(text: string, bytes: number): string {
  return text.length > bytes ? `${text.slice(0, bytes)}…` : text
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEnvelope(stdout: string): ComputeProviderResponse | null {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Some adapters print progress lines before the JSON object; retry the last line.
    const lastLine = trimmed.split('\n').findLast((line) => line.trim()) ?? ''
    try {
      parsed = JSON.parse(lastLine)
    } catch {
      return null
    }
  }
  if (!isRecord(parsed)) {
    return null
  }
  if (parsed.ok === true) {
    return { ok: true, data: parsed.data }
  }
  if (parsed.ok === false && isRecord(parsed.error)) {
    const error = parsed.error
    const code = typeof error.code === 'string' ? error.code : 'UPSTREAM_ERROR'
    return {
      ok: false,
      error: {
        code: code as ComputeErrorCode,
        message: typeof error.message === 'string' ? error.message : 'provider call failed',
        retryable: typeof error.retryable === 'boolean' ? error.retryable : undefined,
        authRequired: typeof error.authRequired === 'boolean' ? error.authRequired : undefined,
        remediation: typeof error.remediation === 'string' ? error.remediation : undefined
      }
    }
  }
  return null
}

/**
 * `localPath` params name a path on *this* host, but the provider process
 * runs with cwd = its install dir, so a relative value would silently land
 * inside the plugin directory. Absolutize against the caller's cwd (the
 * `orca compute` / MCP-server process cwd) before the params leave.
 */
function absolutizeCallerPaths(
  action: ComputeAction,
  params: ComputeActionParams
): ComputeActionParams {
  if (action !== 'sync' && action !== 'pull') {
    return params
  }
  const localPath = params.localPath
  if (typeof localPath !== 'string' || localPath.length === 0 || isAbsolute(localPath)) {
    return params
  }
  return { ...params, localPath: resolve(process.cwd(), localPath) }
}

export function createOneshotTransport(entry: ComputeProviderEntry): ComputeTransport {
  const { manifest, dir } = entry
  return {
    kind: 'oneshot',
    async call(action, params, options = {}) {
      const wireParams = absolutizeCallerPaths(action, params ?? {})
      const argv = [...manifest.command, action, '--json']
      let result
      try {
        result = await runProcess({
          program: argv[0],
          args: argv.slice(1),
          cwd: dir,
          input: JSON.stringify(wireParams),
          timeoutMs: options.timeoutMs ?? DEFAULT_ONESHOT_TIMEOUT_MS,
          maxOutputBytes: options.maxOutputBytes,
          signal: options.signal
        })
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'PROVIDER_UNAVAILABLE',
            message: `failed to start provider '${entry.id}': ${error instanceof Error ? error.message : String(error)}`,
            retryable: true
          }
        }
      }
      if (result.timedOut) {
        return {
          ok: false,
          error: {
            code: 'TIMEOUT',
            message: `provider '${entry.id}' ${action} timed out after ${options.timeoutMs ?? DEFAULT_ONESHOT_TIMEOUT_MS}ms`,
            retryable: true
          }
        }
      }
      if (result.outputTruncated) {
        return {
          ok: false,
          error: {
            code: 'OUTPUT_TRUNCATED',
            message: `provider '${entry.id}' ${action} output exceeded the capture bound; result discarded`,
            retryable: false
          }
        }
      }
      const envelope = parseEnvelope(result.stdout)
      if (envelope) {
        // A non-zero exit contradicts an ok envelope: the provider failed after
        // (or while) printing success, so the result cannot be trusted.
        if (envelope.ok && result.code !== 0) {
          return {
            ok: false,
            error: {
              code: 'UPSTREAM_ERROR',
              message: `provider '${entry.id}' ${action} exited ${result.code} after reporting success: ${excerpt(result.stderr.trim(), STDERR_EXCERPT_BYTES)}`,
              retryable: true
            }
          }
        }
        return envelope
      }
      return {
        ok: false,
        error: {
          code: 'UPSTREAM_ERROR',
          message: `provider '${entry.id}' ${action} exited ${result.code ?? result.signal}: ${excerpt(result.stderr.trim() || result.stdout.trim(), STDERR_EXCERPT_BYTES) || 'no output'}`,
          retryable: result.code !== 0 ? undefined : false
        }
      }
    }
  }
}

function unsupportedStdioRpc(entry: ComputeProviderEntry): ComputeTransport {
  return {
    kind: 'stdio-rpc',
    call() {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'ACTION_NOT_SUPPORTED',
          message: `provider '${entry.id}' declares transport 'stdio-rpc' but has no serveCommand`
        }
      })
    }
  }
}

/**
 * `stdio-rpc` providers get one persistent worker per manifest; when no
 * `serveCommand` is declared the transport fails closed. A provider that also
 * ships a oneshot `command` can still be reached through `command` when the
 * persistent worker cannot start — the service falls back per call.
 */
export function createStdioRpcTransport(entry: ComputeProviderEntry): ComputeTransport {
  const { manifest } = entry
  const idleShutdownMs =
    typeof manifest.idleShutdownSeconds === 'number' ? manifest.idleShutdownSeconds * 1000 : undefined
  const worker = new StdioRpcWorker({ entry, idleShutdownMs })
  // Fallback is limited to spawn-time failure: a worker that died mid-call
  // already rejected its pending requests, so retrying `up` through oneshot
  // here cannot double-allocate — the service sees one logical call.
  const oneshot = createOneshotTransport(entry)
  return {
    kind: 'stdio-rpc',
    async call(action, params, options) {
      const response = await worker.call(
        action,
        absolutizeCallerPaths(action, params ?? {}),
        options
      )
      if (
        !response.ok &&
        response.error.code === 'PROVIDER_UNAVAILABLE' &&
        worker.lastFailureWasSpawn
      ) {
        return oneshot.call(action, params ?? {}, options)
      }
      return response
    },
    dispose: () => worker.dispose()
  }
}

export function createProviderTransport(
  entry: ComputeProviderEntry,
  manifest: ComputeProviderManifest = entry.manifest
): ComputeTransport {
  if (manifest.transport === 'stdio-rpc') {
    if (manifest.serveCommand) {
      return createStdioRpcTransport({ ...entry, manifest })
    }
    return unsupportedStdioRpc(entry)
  }
  return createOneshotTransport({ ...entry, manifest })
}
