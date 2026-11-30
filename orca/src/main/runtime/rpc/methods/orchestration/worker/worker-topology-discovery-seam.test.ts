import { describe, expect, it, vi } from 'vitest'
import { createTerminalRevealWarning } from '../../../../orca-runtime-terminal-reveal-recovery'
import { workerTerminalSurfaceFromEffects } from '../../../../orchestration/worker-terminal-ownership'
import { createExistingWorktreeWorkerTerminal } from './worker-topology'
import type { WorkerTerminalCreate, WorkerTerminalCreator } from './worker-topology'

// Why this file exists: the discovery fact crosses a writer/reader seam that no test used to cross.
// `worker-topology` writes `worker_dispatches.effects` (JSON), and `worker-terminal-ownership` reads
// it back to decide whether a claim may be attributed to a user or whether release keeps authority.
// Each side was unit-tested against its own fixture, so renaming the field on one side (or widening
// the reader back to "any warning means undiscoverable") would have broken release silently, in
// production, with both suites green. These assertions go through the serialized form on purpose.

const workerEffectsRuntime = (created: { handle: string; warning?: string }) => {
  const createTerminal = vi.fn(async (): Promise<WorkerTerminalCreate> => ({
    surface: 'background',
    ...created
  }))
  const runtime: WorkerTerminalCreator = { createTerminal }
  return { createTerminal, runtime }
}

const createWorkerTerminal = async (created: { handle: string; warning?: string }) => {
  const { runtime } = workerEffectsRuntime(created)
  const effects: Parameters<typeof createExistingWorktreeWorkerTerminal>[0]['effects'] = []
  await createExistingWorktreeWorkerTerminal({
    runtime,
    worktreeId: 'folder',
    agent: 'codex',
    taskId: 'task_seam_fixture',
    effects
  })
  // The durable form, exactly as `worker-dispatch-authority` persists it and `worker-show` reads it.
  const effectsJson = JSON.stringify(effects)
  return { effects, effectsJson, handle: created.handle }
}

describe('worker terminal discovery writer/reader seam', () => {
  it('the write side emits the field names the read side consumes', async () => {
    const handle = 'term_seam_undiscoverable'
    const { effects } = await createWorkerTerminal({
      handle,
      warning: createTerminalRevealWarning(handle)
    })
    // Why pin the literal shape: `discoverable` and `discovery` are the contract between two files
    // owned by different changes. A rename has to fail here, not in a release receipt.
    expect(JSON.parse(JSON.stringify(effects))[0]).toMatchObject({
      kind: 'terminal',
      id: handle,
      surface: 'background',
      discovery: { discoverable: false, reason: 'no_renderer' }
    })
  })

  it('an undiscoverable create reads back as undiscoverable, not as a background surface', async () => {
    const handle = 'term_seam_reader_undiscoverable'
    const { effectsJson } = await createWorkerTerminal({
      handle,
      warning: createTerminalRevealWarning(handle)
    })
    expect(workerTerminalSurfaceFromEffects(effectsJson, handle)).toBe('undiscoverable')
  })

  it('an adopted create reads back as the recorded background surface', async () => {
    const handle = 'term_seam_reader_adopted'
    const { effectsJson } = await createWorkerTerminal({ handle })
    expect(workerTerminalSurfaceFromEffects(effectsJson, handle)).toBe('background')
  })

  it('an unrelated create warning is not read as an undiscoverable terminal', async () => {
    // The state-3 half of the classifier contract, seen from the reader: this is the case that used
    // to be misread, and misreading it fences a healthy terminal's release forever (issue #69).
    const handle = 'term_seam_reader_unrelated_warning'
    const { effectsJson } = await createWorkerTerminal({
      handle,
      warning: 'Terminal is running with a reduced launch mode.'
    })
    expect(workerTerminalSurfaceFromEffects(effectsJson, handle)).toBe('background')
  })

  it('the reader trusts the structured field without the warning sentence', async () => {
    // The writer no longer has to produce the sentence for the verdict to survive; a row whose
    // prose was reworded (or never matched) still releases correctly.
    const handle = 'term_seam_reader_field_only'
    const effectsJson = JSON.stringify([
      { kind: 'terminal', id: handle, surface: 'background', discovery: { discoverable: false } }
    ])
    expect(workerTerminalSurfaceFromEffects(effectsJson, handle)).toBe('undiscoverable')
  })

  it('the reader keeps the pre-code bridge for rows written before the field existed', async () => {
    // Legacy rows are frozen JSON: their sentence can never be reworded, so the substring bridge
    // stays correct for them and must not be the general rule (see the case above).
    const handle = 'term_seam_reader_legacy_row'
    const effectsJson = JSON.stringify([
      {
        kind: 'terminal',
        id: handle,
        surface: 'background',
        warning: `Terminal ${handle} is running, but Orca could not make it discoverable.`
      }
    ])
    expect(workerTerminalSurfaceFromEffects(effectsJson, handle)).toBe('undiscoverable')
  })
})
