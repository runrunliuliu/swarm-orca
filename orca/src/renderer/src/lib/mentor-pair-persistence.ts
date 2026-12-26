import { z } from 'zod'
import { isTuiAgent } from '../../../shared/tui-agent-config'
import type { TuiAgent } from '../../../shared/tui-agent'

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
