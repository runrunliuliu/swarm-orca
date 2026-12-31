import type {
  ComputeActionParams,
  ComputeGuardrails,
  ComputeInvokeMethod,
  ComputeInvokeResponse,
  ComputeJob,
  ComputeProviderCapabilities,
  ComputeProviderManifest,
  ComputeQuota,
  ComputeSession
} from '../../../../shared/compute-types'

/**
 * Renderer-side view model for the Compute panel. Provider payloads cross IPC
 * as `unknown`, so every parser here is defensive: a malformed provider
 * degrades that section to an error line instead of taking the panel down.
 */

export type ComputeInvoke = (
  method: ComputeInvokeMethod,
  params?: ComputeActionParams
) => Promise<ComputeInvokeResponse>

export type ComputeProviderView = {
  id: string
  dir: string
  manifest: ComputeProviderManifest
}

export type ComputeProviderProblemView = {
  dir: string
  code: string
  message: string
}

export type ComputeAuthView = {
  status?: string
  account?: string
  loginUrl?: string
}

export type ComputeProviderRuntime = {
  auth?: ComputeAuthView
  authError?: string
  authErrorCode?: string
  quota?: ComputeQuota | null
  quotaError?: string
  sessions: ComputeSession[]
  listError?: string
}

export type ComputePanelSnapshot = {
  providers: ComputeProviderView[]
  problems: ComputeProviderProblemView[]
  runtime: Record<string, ComputeProviderRuntime>
  guardrails: ComputeGuardrails | null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

async function invokeOk(
  invoke: ComputeInvoke,
  method: ComputeInvokeMethod,
  params?: ComputeActionParams
): Promise<{ ok: true; result: unknown } | { ok: false; error: string; code?: string }> {
  try {
    const response = await invoke(method, params)
    if (response.ok) {
      return { ok: true, result: response.result }
    }
    return { ok: false, error: response.error.message, code: response.error.code }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function parseProvidersResult(result: unknown): {
  providers: ComputeProviderView[]
  problems: ComputeProviderProblemView[]
} {
  const providers: ComputeProviderView[] = []
  const problems: ComputeProviderProblemView[] = []
  if (!isRecord(result)) {
    return { providers, problems }
  }
  if (Array.isArray(result.providers)) {
    for (const entry of result.providers) {
      if (!isRecord(entry) || !isRecord(entry.manifest)) {
        continue
      }
      const id = asString(entry.id) ?? asString(entry.manifest.id)
      if (!id) {
        continue
      }
      providers.push({
        id,
        dir: asString(entry.dir) ?? '',
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: provider manifests cross IPC as unknown; the panel only reads declared optional fields.
        manifest: entry.manifest as unknown as ComputeProviderManifest
      })
    }
  }
  if (Array.isArray(result.problems)) {
    for (const problem of result.problems) {
      if (isRecord(problem)) {
        problems.push({
          dir: asString(problem.dir) ?? '',
          code: asString(problem.code) ?? 'PROVIDER_INVALID',
          message: asString(problem.message) ?? 'invalid provider'
        })
      }
    }
  }
  return { providers, problems }
}

export function parseAuthResult(result: unknown): ComputeAuthView {
  if (!isRecord(result)) {
    return {}
  }
  return {
    status: asString(result.authStatus) ?? asString(result.status),
    account: asString(result.account),
    loginUrl: asString(result.loginUrl)
  }
}

export function parseQuotaResult(result: unknown, provider: string): ComputeQuota | null {
  if (!isRecord(result)) {
    return null
  }
  return {
    provider,
    unit: asString(result.unit) ?? '',
    remaining: typeof result.remaining === 'number' ? result.remaining : null,
    used: typeof result.used === 'number' ? result.used : null,
    limit: typeof result.limit === 'number' ? result.limit : null,
    updatedAt: asString(result.updatedAt) ?? ''
  }
}

function parseSession(value: unknown): ComputeSession | null {
  if (!isRecord(value)) {
    return null
  }
  const id = asString(value.id)
  const provider = asString(value.provider)
  const providerSessionId = asString(value.providerSessionId)
  if (!id || !provider || !providerSessionId) {
    return null
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: required identity fields were just validated; remaining fields degrade to undefined-safe reads.
  return value as unknown as ComputeSession
}

export function parseSessionsResult(result: unknown): ComputeSession[] {
  if (!Array.isArray(result)) {
    return []
  }
  return result.map(parseSession).filter((session): session is ComputeSession => session !== null)
}

export function parseJobsResult(result: unknown): ComputeJob[] {
  const list = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.jobs)
      ? result.jobs
      : []
  return list
    .map((job) =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: job records cross IPC as unknown; the id check below is the only field the list relies on.
      isRecord(job) ? (job as unknown as ComputeJob) : null
    )
    .filter((job): job is ComputeJob => job !== null && typeof job.id === 'string')
}

/** Job logs arrive provider-shaped; normalize the common envelopes to text. */
export function parseJobLogsResult(result: unknown): string {
  if (typeof result === 'string') {
    return result
  }
  if (Array.isArray(result)) {
    return result.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')
  }
  if (isRecord(result)) {
    for (const key of ['logs', 'log', 'stdout', 'output', 'content', 'text'] as const) {
      const value = result[key]
      if (typeof value === 'string') {
        return value
      }
    }
    return JSON.stringify(result, null, 2)
  }
  return result === undefined || result === null ? '' : JSON.stringify(result, null, 2)
}

export function providerCapabilities(
  provider: ComputeProviderView
): ComputeProviderCapabilities | null {
  const caps = provider.manifest.capabilities
  if (!caps) {
    return null
  }
  return {
    id: provider.id,
    displayName: provider.manifest.displayName,
    tiers: caps.tiers,
    storageMode: caps.storageMode,
    supports: caps.supports
  }
}

/** Live = allocated and billing: starting or running. */
export function isLiveSession(session: ComputeSession): boolean {
  return session.state === 'starting' || session.state === 'running'
}

export function liveSessionCount(sessions: readonly ComputeSession[]): number {
  return sessions.filter(isLiveSession).length
}

export function formatSessionAge(createdAt: string, now: number): string {
  const started = Date.parse(createdAt)
  if (!Number.isFinite(started)) {
    return ''
  }
  const minutes = Math.max(0, Math.floor((now - started) / 60_000))
  if (minutes < 60) {
    return `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 48) {
    return `${hours}h ${minutes % 60}m`
  }
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

export type ComputePanelData = {
  snapshot: ComputePanelSnapshot | null
  loading: boolean
  error: string | null
}

/**
 * One refresh round: providers first (list() throws PROVIDER_NOT_FOUND without
 * an explicit provider when zero or several are installed), then per-provider
 * auth/quota/session fan-out plus guardrails. Per-provider failures degrade to
 * that provider's error fields, never to a whole-panel failure.
 */
export async function loadComputeSnapshot(invoke: ComputeInvoke): Promise<ComputePanelSnapshot> {
  const discovery = await invokeOk(invoke, 'providers')
  if (!discovery.ok) {
    throw new Error(discovery.error)
  }
  const { providers, problems } = parseProvidersResult(discovery.result)

  const guardrailsResult = await invokeOk(invoke, 'guardrails.get')
  const guardrails =
    guardrailsResult.ok && isRecord(guardrailsResult.result)
      ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: guardrails.get returns the stored record verbatim; the drawer reads only declared optional fields.
        (guardrailsResult.result as unknown as ComputeGuardrails)
      : null

  const runtimeEntries = await Promise.all(
    providers.map(async (provider): Promise<[string, ComputeProviderRuntime]> => {
      const runtime: ComputeProviderRuntime = { sessions: [] }
      const [auth, quota, sessions] = await Promise.all([
        invokeOk(invoke, 'auth', { provider: provider.id, action: 'status' }),
        invokeOk(invoke, 'quota', { provider: provider.id }),
        invokeOk(invoke, 'list', { provider: provider.id })
      ])
      if (auth.ok) {
        runtime.auth = parseAuthResult(auth.result)
      } else {
        runtime.authError = auth.error
        runtime.authErrorCode = auth.code
      }
      if (quota.ok) {
        runtime.quota = parseQuotaResult(quota.result, provider.id)
      } else {
        runtime.quotaError = quota.error
      }
      if (sessions.ok) {
        runtime.sessions = parseSessionsResult(sessions.result)
      } else {
        runtime.listError = sessions.error
      }
      return [provider.id, runtime]
    })
  )

  return {
    providers,
    problems,
    runtime: Object.fromEntries(runtimeEntries),
    guardrails
  }
}
