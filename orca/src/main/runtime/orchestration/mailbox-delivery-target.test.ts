import { describe, expect, it, vi } from 'vitest'
import { OrchestrationMailboxDeliveryTarget } from './mailbox-delivery-target'
import { OrchestrationDb } from './db/orchestration-db'

const PANE_KEY = 'tab_1:11111111-1111-4111-8111-111111111111'

function makeTarget(db: OrchestrationDb, liveHandles: Record<string, string>) {
  return new OrchestrationMailboxDeliveryTarget({
    getDb: () => db,
    getTerminalHandleForPaneKey: (paneKey) => liveHandles[paneKey] ?? null,
    hasTerminalHandle: (handle) => Object.values(liveHandles).includes(handle),
    isStructuredWorkerHandle: () => false,
    canProbePtyLiveness: () => false,
    controllerKnowsPtyIsLive: () => true,
    isLeafPtyProvenAbsent: async () => false
  })
}

describe('OrchestrationMailboxDeliveryTarget.resolveTerminalHandle (#237)', () => {
  it('resolves run: owners through coordinator_pane_key when coordinator_handle is null', () => {
    const db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'ui pane',
      coordinatorHandle: null,
      coordinatorPaneKey: PANE_KEY,
      kind: 'auto_pane'
    })
    const target = makeTarget(db, { [PANE_KEY]: 'term_live' })

    expect(target.resolveTerminalHandle(`run:${run.id}`)).toBe('term_live')
  })

  it('prefers the paneKey-resolved handle over a stale coordinator_handle', () => {
    const db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'rpc pane',
      coordinatorHandle: 'term_bound',
      coordinatorPaneKey: PANE_KEY,
      kind: 'auto_pane'
    })
    const target = makeTarget(db, { [PANE_KEY]: 'term_live' })

    expect(target.resolveTerminalHandle(`run:${run.id}`)).toBe('term_live')
  })

  it('falls back to coordinator_handle when the pane key resolves nothing', () => {
    const db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'rpc pane',
      coordinatorHandle: 'term_bound',
      coordinatorPaneKey: 'tab_gone:22222222-2222-4222-8222-222222222222',
      kind: 'auto_pane'
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const target = makeTarget(db, { term_bound: 'term_bound' })

    expect(target.resolveTerminalHandle(`run:${run.id}`)).toBe('term_bound')
    warn.mockRestore()
  })

  it('returns null when neither handle nor pane resolves to a live terminal', () => {
    const db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'dead pane',
      coordinatorHandle: null,
      coordinatorPaneKey: PANE_KEY,
      kind: 'auto_pane'
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const target = makeTarget(db, {})

    expect(target.resolveTerminalHandle(`run:${run.id}`)).toBeNull()
    warn.mockRestore()
  })
})
