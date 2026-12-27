import { z } from 'zod'
import { isTuiAgent } from '../../../shared/tui-agent-config'
import type { TuiAgent } from '../../../shared/tui-agent'
import {
  callRuntimeRpc,
  hasRuntimeRpcErrorCode,
  type RuntimeClientTarget
} from '@/runtime/runtime-rpc-client'
import {
  MentoredPairRecordSchema,
  type MentoredPairSchema
} from '../../../shared/rpc-contract/orchestration-mentored-pair-params'

export type RuntimeMentoredPair = z.infer<typeof MentoredPairRecordSchema>
export type MentoredPairUpsert = z.infer<typeof MentoredPairSchema>
export type MentoredPairPatch = {
  status?: 'active' | 'released'
  releasedAt?: number | null
  lastTurnCount?: number | null
  barDismissed?: boolean
}

const RPC_TIMEOUT_MS = 10_000

/**
 * Runtime `mentored_pairs` rows are the pair's durable record (issue #599); localStorage below
 * is only a one-time backfill source and an old-host fallback. The write wrappers return
 * null/false on any failure — pair-state sync must never break a launch, release or delivery.
 *
 * Three outcomes, never collapsed: `ok` is a verified list (empty included),
 * `unsupported` is an explicit method_not_found old host, and `unavailable`
 * is timeout/transport/malformed — an absent row only means anything on `ok`.
 */
export type RuntimeMentoredPairList =
  | { kind: 'ok'; pairs: RuntimeMentoredPair[] }
  | { kind: 'unsupported' }
  | { kind: 'unavailable' }

export async function listRuntimeMentoredPairs(
  target: RuntimeClientTarget,
  worktreeId?: string
): Promise<RuntimeMentoredPairList> {
  let result: { pairs?: unknown }
  try {
    result = await callRuntimeRpc<{ pairs?: unknown }>(
      target,
      'orchestration.mentoredPairList',
      worktreeId ? { worktreeId } : {},
      { timeoutMs: RPC_TIMEOUT_MS }
    )
  } catch (error) {
    return {
      kind: hasRuntimeRpcErrorCode(error, 'method_not_found')
        ? 'unsupported'
        : 'unavailable'
    }
  }
  if (!result || typeof result !== 'object' || !Array.isArray(result.pairs)) {
    return { kind: 'unavailable' }
  }
  const pairs: RuntimeMentoredPair[] = []
  for (const value of result.pairs) {
    const parsed = MentoredPairRecordSchema.safeParse(value)
    // A corrupt row is not an absent row: fail closed so the delivery gate
    // cannot treat an unverifiable list as "no pair".
    if (!parsed.success) {
      return { kind: 'unavailable' }
    }
    pairs.push(parsed.data)
  }
  return { kind: 'ok', pairs }
}

export async function upsertRuntimeMentoredPair(
  target: RuntimeClientTarget,
  pair: MentoredPairUpsert,
  opts: { onlyIfAbsent?: boolean } = {}
): Promise<RuntimeMentoredPair | null> {
  try {
    const result = await callRuntimeRpc<{ pair?: unknown }>(
      target,
      'orchestration.mentoredPairUpsert',
      { pair, onlyIfAbsent: opts.onlyIfAbsent === true },
      { timeoutMs: RPC_TIMEOUT_MS }
    )
    const parsed = MentoredPairRecordSchema.safeParse(result.pair)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export async function patchRuntimeMentoredPair(
  target: RuntimeClientTarget,
  worktreeId: string,
  runId: string,
  patch: MentoredPairPatch
): Promise<boolean> {
  try {
    await callRuntimeRpc(
      target,
      'orchestration.mentoredPairPatch',
      { worktreeId, runId, patch },
      { timeoutMs: RPC_TIMEOUT_MS }
    )
    return true
  } catch {
    return false
  }
}

export async function deleteRuntimeMentoredPair(
  target: RuntimeClientTarget,
  worktreeId: string
): Promise<boolean> {
  try {
    await callRuntimeRpc(
      target,
      'orchestration.mentoredPairDelete',
      { worktreeId },
      { timeoutMs: RPC_TIMEOUT_MS }
    )
    return true
  } catch {
    return false
  }
}

const STORAGE_KEY = 'orca:mentoredPairs:v1'
const savedTerminalSchema = z.object({
  handle: z.string().min(1),
  ptyId: z.string().min(1),
  incarnationId: z.string().min(1).nullable(),
  executionHostId: z.string().min(1).nullable()
})
const savedPairSchema = z
  .object({
    worktreeId: z.string().min(1),
    runtimeEnvironmentId: z.string().min(1).nullable(),
    runId: z.string().min(1),
    worker: savedTerminalSchema,
    mentor: savedTerminalSchema,
    workerAgent: z.custom<TuiAgent>(isTuiAgent),
    mentorAgent: z.custom<TuiAgent>(isTuiAgent),
    mentorModel: z.string().min(1).nullable().optional(),
    layout: z.enum(['split', 'tabs']),
    status: z.enum(['active', 'released']).optional(),
    releasedAt: z.number().int().nonnegative().nullable().optional(),
    lastTurnCount: z.number().int().nonnegative().nullable().optional(),
    barDismissed: z.boolean().optional(),
    createdAt: z.number().int().nonnegative()
  })
  .refine(({ worker, mentor }) => worker.handle !== mentor.handle && worker.ptyId !== mentor.ptyId)

export type SavedMentoredPair = z.infer<typeof savedPairSchema>

export function readSavedMentoredPairs(): SavedMentoredPair[] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(stored)
      ? stored.flatMap((value: unknown) => {
          const parsed = savedPairSchema.safeParse(value)
          return parsed.success ? [parsed.data] : []
        })
      : []
  } catch {
    return []
  }
}

function writeSavedMentoredPairs(pairs: SavedMentoredPair[]): void {
  try {
    if (pairs.length === 0) {
      globalThis.localStorage?.removeItem(STORAGE_KEY)
    } else {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(pairs))
    }
  } catch {
    console.warn('[mentored-pair] could not persist recovery state')
  }
}

export function saveMentoredPair(pair: SavedMentoredPair): void {
  const parsed = savedPairSchema.safeParse(pair)
  if (!parsed.success) {
    return
  }
  const others = readSavedMentoredPairs().filter((saved) => saved.worktreeId !== pair.worktreeId)
  writeSavedMentoredPairs([...others, parsed.data])
}

export function updateSavedMentoredPair(
  worktreeId: string,
  patch: Partial<
    Pick<SavedMentoredPair, 'status' | 'releasedAt' | 'lastTurnCount' | 'barDismissed'>
  >
): void {
  const pairs = readSavedMentoredPairs()
  const existing = pairs.find((pair) => pair.worktreeId === worktreeId)
  if (!existing) {
    return
  }
  saveMentoredPair({ ...existing, ...patch })
}

export function forgetSavedMentoredPairs(worktreeIds: readonly string[]): void {
  const pairs = readSavedMentoredPairs()
  const remaining = pairs.filter((pair) => !worktreeIds.includes(pair.worktreeId))
  if (remaining.length !== pairs.length) {
    writeSavedMentoredPairs(remaining)
  }
}

export function toMentoredPairUpsert(args: {
  worktreeId: string
  runId: string
  worker: SavedMentoredPair['worker']
  mentor: SavedMentoredPair['mentor']
  workerAgent: TuiAgent
  mentorAgent: TuiAgent
  mentorModel?: string | null
  layout: 'split' | 'tabs'
  status?: 'active' | 'released'
  source?: 'ui' | 'auto_evolve'
  releasedAt?: number | null
  lastTurnCount?: number | null
  barDismissed?: boolean
  createdAt: number
}): MentoredPairUpsert {
  return {
    worktreeId: args.worktreeId,
    runId: args.runId,
    worker: args.worker,
    mentor: args.mentor,
    workerAgent: args.workerAgent,
    mentorAgent: args.mentorAgent,
    mentorModel: args.mentorModel ?? null,
    layout: args.layout,
    status: args.status ?? 'active',
    source: args.source ?? 'ui',
    releasedAt: args.releasedAt ?? null,
    lastTurnCount: args.lastTurnCount ?? null,
    barDismissed: args.barDismissed ?? false,
    createdAt: args.createdAt
  }
}

/** localStorage rows predate `source`; every one of them came from the UI launch path. */
export function savedToMentoredPairUpsert(saved: SavedMentoredPair): MentoredPairUpsert {
  return toMentoredPairUpsert({
    worktreeId: saved.worktreeId,
    runId: saved.runId,
    worker: saved.worker,
    mentor: saved.mentor,
    workerAgent: saved.workerAgent,
    mentorAgent: saved.mentorAgent,
    mentorModel: saved.mentorModel ?? null,
    layout: saved.layout,
    status: saved.status ?? 'active',
    releasedAt: saved.releasedAt ?? null,
    lastTurnCount: saved.lastTurnCount ?? null,
    barDismissed: saved.barDismissed ?? false,
    createdAt: saved.createdAt
  })
}
