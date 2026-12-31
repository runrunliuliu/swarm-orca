import { resolve } from 'node:path'
import type { CommandHandler, HandlerContext } from '../dispatch'
import { printResult } from '../format'
import { RuntimeClientError } from '../runtime/types'
import { readOrcaCliVersion } from '../cli-version'
import { ComputeService } from '../../main/compute/compute-service'
import { serveComputeMcpStdio } from '../../main/compute/compute-mcp-server'
import type { ComputeActionParams } from '../../shared/compute-types'

function flagValue(ctx: HandlerContext, name: string): string | undefined {
  const value = ctx.flags.get(name)
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new RuntimeClientError('invalid_argument', `--${name} requires a value`)
  }
  return value
}

function requiredFlag(ctx: HandlerContext, name: string): string {
  const value = flagValue(ctx, name)
  if (value === undefined) {
    throw new RuntimeClientError('invalid_argument', `--${name} is required`)
  }
  return value
}

/** `localPath` names a path on the caller's host; the runtime resolves it against its own cwd, so absolutize here first. */
function callerLocalPath(ctx: HandlerContext, value: string): string {
  return resolve(ctx.cwd, value)
}

function providerParam(ctx: HandlerContext): ComputeActionParams {
  const provider = flagValue(ctx, 'provider')
  return provider ? { provider } : {}
}

function withProvider(ctx: HandlerContext, params: ComputeActionParams): ComputeActionParams {
  return { ...providerParam(ctx), ...params }
}

/** Long-running actions get a wider RPC window than the default method timeout. */
const LONG_RUNNING_TIMEOUT_MS = 15 * 60_000

async function callCompute<TResult>(
  ctx: HandlerContext,
  method: string,
  params: ComputeActionParams,
  timeoutMs?: number
) {
  return timeoutMs
    ? ctx.client.call<TResult>(method, params, { timeoutMs })
    : ctx.client.call<TResult>(method, params)
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/**
 * Best-effort Run binding of the calling terminal. Owner metadata is advisory,
 * so every failure (no handle, older runtime, non-coordinator terminal) omits
 * the field rather than failing `up`.
 */
async function callerRunId(ctx: HandlerContext): Promise<string | undefined> {
  const from = envValue('ORCA_TERMINAL_HANDLE')
  if (!from) {
    return undefined
  }
  try {
    const response = await ctx.client.call<{ run?: { id?: unknown } | null }>(
      'orchestration.runCurrent',
      { from },
      { timeoutMs: 10_000 }
    )
    const id = response.result?.run?.id
    return typeof id === 'string' && id.trim() ? id : undefined
  } catch {
    return undefined
  }
}

/** Explicit --owner-* flags win; unset fields fall back to the caller's Orca/Swarm context. */
async function resolveOwner(
  ctx: HandlerContext,
  flags: { worktree?: string; run?: string; task?: string }
): Promise<Record<string, string> | undefined> {
  const owner: Record<string, string> = {}
  const worktreeId = flags.worktree ?? envValue('ORCA_WORKTREE_ID')
  const taskId = flags.task ?? envValue('ORCA_TASK_ID')
  const runId = flags.run ?? envValue('ORCA_RUN_ID') ?? (await callerRunId(ctx))
  if (worktreeId) {
    owner.worktreeId = worktreeId
  }
  if (runId) {
    owner.runId = runId
  }
  if (taskId) {
    owner.taskId = taskId
  }
  return Object.keys(owner).length > 0 ? owner : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatProviders(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.providers)) {
    return JSON.stringify(value, null, 2)
  }
  const lines = value.providers.map((entry) => {
    if (!isRecord(entry) || !isRecord(entry.manifest)) {
      return JSON.stringify(entry)
    }
    const manifest = entry.manifest
    return `${String(entry.id)}  ${String(manifest.displayName ?? '')}  ${String(manifest.transport ?? '')}`
  })
  const problems = Array.isArray(value.problems) ? value.problems : []
  for (const problem of problems) {
    if (isRecord(problem)) {
      lines.push(`! ${String(problem.dir)}: ${String(problem.message)}`)
    }
  }
  return lines.length > 0 ? lines.join('\n') : 'no compute providers installed'
}

function formatSessions(value: unknown): string {
  if (!Array.isArray(value)) {
    return JSON.stringify(value, null, 2)
  }
  if (value.length === 0) {
    return 'no compute sessions'
  }
  return value
    .map((session) => {
      if (!isRecord(session)) {
        return JSON.stringify(session)
      }
      const parts = [
        String(session.id ?? '?'),
        String(session.state ?? '?'),
        session.tier ? `tier=${String(session.tier)}` : null,
        session.lastActivityAt ? `active=${String(session.lastActivityAt)}` : null,
        session.keepAlive ? 'keepAlive' : null
      ].filter(Boolean)
      return parts.join('  ')
    })
    .join('\n')
}

function formatGeneric(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export const COMPUTE_HANDLERS: Record<string, CommandHandler> = {
  'compute mcp': async () => {
    const service = new ComputeService()
    await serveComputeMcpStdio(service, process.stdin, process.stdout, {
      name: 'orca-compute',
      version: readOrcaCliVersion() ?? 'unknown'
    })
  },
  'compute provider': async (ctx) => {
    const response = await callCompute(ctx, 'compute.providers', {})
    printResult(response, ctx.json, formatProviders)
  },
  'compute doctor': async (ctx) => {
    const response = await callCompute(ctx, 'compute.doctor', providerParam(ctx))
    printResult(response, ctx.json, formatGeneric)
  },
  'compute auth': async (ctx) => {
    const action = flagValue(ctx, 'action')
    const account = flagValue(ctx, 'account')
    const params = withProvider(ctx, {
      ...(action ? { action } : {}),
      ...(account ? { account } : {})
    })
    const response = await callCompute(ctx, 'compute.auth', params)
    printResult(response, ctx.json, formatGeneric)
  },
  'compute up': async (ctx) => {
    const name = flagValue(ctx, 'name')
    const workdir = flagValue(ctx, 'workdir')
    const owner = await resolveOwner(ctx, {
      worktree: flagValue(ctx, 'owner-worktree'),
      run: flagValue(ctx, 'owner-run'),
      task: flagValue(ctx, 'owner-task')
    })
    const params = withProvider(ctx, {
      tier: requiredFlag(ctx, 'tier'),
      ...(name ? { name } : {}),
      ...(workdir ? { workdir } : {}),
      ...(owner ? { owner } : {})
    })
    const response = await callCompute(ctx, 'compute.up', params, LONG_RUNNING_TIMEOUT_MS)
    printResult(response, ctx.json, formatSessions)
  },
  'compute list': async (ctx) => {
    const response = await callCompute(ctx, 'compute.list', providerParam(ctx))
    printResult(response, ctx.json, formatSessions)
  },
  'compute down': async (ctx) => {
    const params = withProvider(ctx, {
      providerSessionId: requiredFlag(ctx, 'session')
    })
    const response = await callCompute(ctx, 'compute.down', params, LONG_RUNNING_TIMEOUT_MS)
    printResult(response, ctx.json, formatGeneric)
  },
  'compute sync': async (ctx) => {
    const remotePath = flagValue(ctx, 'remote-path')
    const params = withProvider(ctx, {
      providerSessionId: requiredFlag(ctx, 'session'),
      localPath: callerLocalPath(ctx, requiredFlag(ctx, 'local-path')),
      ...(remotePath ? { remotePath } : {})
    })
    const response = await callCompute(ctx, 'compute.sync', params, LONG_RUNNING_TIMEOUT_MS)
    printResult(response, ctx.json, formatGeneric)
  },
  'compute run': async (ctx) => {
    const cwd = flagValue(ctx, 'cwd')
    const timeout = flagValue(ctx, 'timeout')
    let timeoutSec: number | undefined
    if (timeout !== undefined) {
      timeoutSec = Number(timeout)
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
        throw new RuntimeClientError('invalid_argument', `--timeout must be a positive number of seconds`)
      }
    }
    const params = withProvider(ctx, {
      providerSessionId: requiredFlag(ctx, 'session'),
      command: requiredFlag(ctx, 'command'),
      ...(cwd ? { cwd } : {}),
      ...(timeoutSec !== undefined ? { timeoutSec } : {})
    })
    const response = await callCompute(ctx, 'compute.run', params, LONG_RUNNING_TIMEOUT_MS)
    printResult(response, ctx.json, formatGeneric)
  },
  'compute job': async (ctx) => {
    const session = flagValue(ctx, 'session')
    const command = flagValue(ctx, 'command')
    const job = flagValue(ctx, 'job')
    const params = withProvider(ctx, {
      op: requiredFlag(ctx, 'op'),
      ...(session ? { providerSessionId: session } : {}),
      ...(command ? { command } : {}),
      ...(job ? { jobId: job } : {})
    })
    const response = await callCompute(ctx, 'compute.job', params, LONG_RUNNING_TIMEOUT_MS)
    printResult(response, ctx.json, formatGeneric)
  },
  'compute pull': async (ctx) => {
    const params = withProvider(ctx, {
      providerSessionId: requiredFlag(ctx, 'session'),
      remotePath: requiredFlag(ctx, 'remote-path'),
      localPath: callerLocalPath(ctx, requiredFlag(ctx, 'local-path'))
    })
    const response = await callCompute(ctx, 'compute.pull', params, LONG_RUNNING_TIMEOUT_MS)
    printResult(response, ctx.json, formatGeneric)
  },
  'compute quota': async (ctx) => {
    const response = await callCompute(ctx, 'compute.quota', providerParam(ctx))
    printResult(response, ctx.json, formatGeneric)
  }
}
