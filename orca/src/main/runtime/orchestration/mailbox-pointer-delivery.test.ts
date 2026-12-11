import { describe, expect, it, vi } from 'vitest'
import { OrchestrationDb } from './db'
import { OrchestrationMailboxPointerDelivery } from './mailbox-pointer-delivery'
import { WRITE_ACCEPTED, type WriteSettlement } from '../../../shared/pty-write-settlement'

const LEAF = {
  tabId: 'tab-1',
  leafId: 'leaf-1',
  ptyId: 'pty-1',
  writable: true,
  lastAgentStatus: 'idle' as const,
  lastAgentStatusObservedLive: true,
  lastOscTitle: null
}

function pointerDeps(db: OrchestrationDb, writePty: () => WriteSettlement) {
  return {
    mailboxOwner: { resolve: () => 'run:run-x' },
    deliveryTarget: { resolveTerminalHandle: () => 'term-1', deferForAbsenceProbe: () => false },
    getDb: () => db,
    getLeaf: () => LEAF,
    getLeafKey: () => 'tab-1:leaf-1',
    getLiveLeafForHandle: () => LEAF,
    isAgentSettledForDelivery: () => true,
    getMessageWaiters: () => undefined,
    getTabTitle: () => null,
    getCliCommand: () => 'orca' as const,
    getTerminalHandleForLeafKey: () => 'term-1',
    resolveSubmitTarget: () => ({
      leaf: LEAF,
      terminalHandle: 'term-1',
      processIncarnation: 'inc-1'
    }),
    isLeafPtyProvenAbsent: async () => false,
    redriveMailbox: vi.fn(),
    writePty
  }
}

describe('pointer delivery against an outstanding Delivery', () => {
  function setup() {
    const db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'outstanding delivery',
      coordinatorHandle: 'term-1',
      coordinatorPaneKey: 'tab-1:leaf-1'
    })
    const mailboxHandle = `run:${run.id}`
    const params = { runId: run.id, consumerGeneration: run.consumer_generation }
    const insert = (subject: string) =>
      db.insertMessage({ runId: run.id, from: 'a', to: mailboxHandle, subject })
    return { db, run, mailboxHandle, params, insert }
  }

  it('suppresses the nudge while every pending row is inside the open Delivery', async () => {
    const { db, mailboxHandle, params, insert } = setup()
    insert('checked')
    db.getOrCreateRunDelivery(params)
    const writePty = vi.fn(() => WRITE_ACCEPTED)
    const delivery = new OrchestrationMailboxPointerDelivery(pointerDeps(db, writePty) as never)

    delivery.deliver(LEAF, { mailboxHandle, skipAbsenceProbe: true })
    await new Promise((resolve) => setImmediate(resolve))

    expect(writePty).not.toHaveBeenCalled()
    db.close()
  })

  it('re-arms the nudge for mail that arrived after the Delivery opened', async () => {
    const { db, mailboxHandle, params, insert } = setup()
    insert('checked')
    db.getOrCreateRunDelivery(params)
    const writePty = vi.fn(() => WRITE_ACCEPTED)
    const delivery = new OrchestrationMailboxPointerDelivery(pointerDeps(db, writePty) as never)

    // The deadlock this guards: check opened a Delivery, the agent has not acked it, and new
    // mail must still reach the pane instead of parking behind hasOutstandingMailboxDelivery.
    insert('arrived later')
    delivery.deliver(LEAF, { mailboxHandle, skipAbsenceProbe: true })
    await new Promise((resolve) => setImmediate(resolve))

    expect(writePty).toHaveBeenCalled()
    db.close()
  })

  it('stops re-nudging once the post-delivery mail is itself pointer-delivered', async () => {
    const { db, mailboxHandle, params, insert } = setup()
    insert('checked')
    db.getOrCreateRunDelivery(params)
    insert('arrived later')
    const writePty = vi.fn(() => WRITE_ACCEPTED)
    const delivery = new OrchestrationMailboxPointerDelivery(pointerDeps(db, writePty) as never)

    delivery.deliver(LEAF, { mailboxHandle, skipAbsenceProbe: true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(writePty).toHaveBeenCalledTimes(1)

    // Settle the staged pointer so both rows carry delivered_at; the next deliver() must find
    // no uncovered work and stay silent rather than re-nudging the same unacked batch.
    db.db
      .prepare(
        `UPDATE messages SET delivered_at = datetime('now'), pointer_enter_pending = 0
         WHERE to_handle = ?`
      )
      .run(mailboxHandle)
    writePty.mockClear()
    delivery.deliver(LEAF, { mailboxHandle, skipAbsenceProbe: true })
    await new Promise((resolve) => setImmediate(resolve))

    expect(writePty).not.toHaveBeenCalled()
    db.close()
  })
})
