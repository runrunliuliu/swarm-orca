import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COORD, OPERATOR, strictCoordinatorHarness } from './strict-coordinator-test-fixture'
import { idOf, resultOf } from './orchestration-session-caller-test-fixture'

describe.each([false, true])('read-only pending inbox (streaming=%s)', (streaming) => {
  let h: ReturnType<typeof strictCoordinatorHarness>
  beforeEach(() => {
    h = strictCoordinatorHarness(streaming)
  })
  afterEach(() => h.close())

  it('filters before limiting and retains delivered, unACKed messages outside the history window', async () => {
    const run = await h.create()
    const terminal = `run:${run}`
    const insert = (subject: string) =>
      h.db.insertMessage({ from: OPERATOR, to: terminal, runId: run, subject })
    const old = insert('old pending')
    h.db.markAsDelivered([old.id])
    const history = Array.from({ length: 150 }, (_, i) => insert(`acked-${i}`))
    h.db.markAsRead(history.map((m) => m.id))
    h.db.insertMessage({
      from: OPERATOR,
      to: terminal,
      runId: run,
      subject: 'not actionable',
      deliveryContract: 'audit_only'
    })
    const before = h.db.getInbox(1000)
    h.nudge.mockClear()
    const query = () => h.call('orchestration.inbox', { terminal, pending: true, limit: 1 })
    const pending = resultOf(await query())
    expect(pending).toMatchObject({
      count: 1,
      filter: { mode: 'pending', terminal, deliveryContract: 'current_delivery' },
      messages: [{ id: old.id, read: 0, delivered_at: expect.any(String) }]
    })
    expect(resultOf(await query())).toEqual(pending)
    expect(h.db.getInbox(1000)).toEqual(before)
    expect(h.db.hasOutstandingMailboxDelivery(terminal)).toBe(false)
    expect(h.nudge).not.toHaveBeenCalled()
    const owner = h.db.getRun(run)
    if (!owner) {
      throw new Error('expected Run')
    }
    const delivery = h.db.getOrCreateMailboxDelivery({
      runId: run,
      mailboxHandle: terminal,
      consumerGeneration: owner.consumer_generation
    })
    if (!delivery) {
      throw new Error('expected outstanding delivery')
    }
    expect(resultOf(await query())).toEqual(pending)
    h.db.acknowledgeMailboxDelivery({
      runId: run,
      mailboxHandle: terminal,
      consumerGeneration: owner.consumer_generation,
      deliveryId: delivery.delivery.id
    })
    expect(resultOf(await query())).toMatchObject({ count: 0, messages: [] })
    const defaultHistory = resultOf(await h.call('orchestration.inbox', { terminal, limit: 100 }))
    expect(defaultHistory.count).toBe(100)
    expect(defaultHistory.filter).toBeUndefined()
  })

  it('keeps full pending windows valid, FIFO, scoped and bounded', async () => {
    const run = await h.create()
    const terminal = `run:${run}`
    const rows = Array.from({ length: 5 }, (_, i) =>
      h.db.insertMessage({ from: OPERATOR, to: terminal, runId: run, subject: `${i}` })
    )
    h.db.insertMessage({ from: OPERATOR, to: OPERATOR, runId: run, subject: 'other mailbox' })
    expect(
      resultOf(await h.call('orchestration.inbox', { terminal, pending: true, limit: 2 }))
    ).toMatchObject({ count: 2, messages: [{ id: rows[0]?.id }, { id: rows[1]?.id }] })
    expect(h.db.getUnreadMessages(terminal, ['status'], 1)).toHaveLength(1)
    expect(h.db.getUnreadMessages(terminal)).toHaveLength(5)
  })

  it('requires explicit scope and a positive integral limit', async () => {
    const run = await h.create()
    for (const params of [
      { pending: true },
      ...[0, -1, 1.5].map((limit) => ({ pending: true, terminal: `run:${run}`, limit }))
    ]) {
      expect(await h.call('orchestration.inbox', params)).toMatchObject({ ok: false })
    }
  })
})

describe.each([false, true])('read-only Run inbox history (streaming=%s)', (streaming) => {
  let h: ReturnType<typeof strictCoordinatorHarness>
  beforeEach(() => {
    h = strictCoordinatorHarness(streaming)
  })
  afterEach(() => h.close())

  it('reads all messages for a Run after runUnbind without consuming unread or leaking across Runs', async () => {
    const firstId = idOf(
      resultOf(
        await h.call(
          'orchestration.runCreate',
          { objective: 'Mentored pair: one', from: COORD },
          COORD
        )
      ).run
    )
    const second = h.db.createRun({
      objective: 'Mentored pair: two',
      coordinatorHandle: 'term_worker_2',
      coordinatorPaneKey: 'pane:worker_2'
    })
    const m1 = h.db.insertMessage({
      from: COORD,
      to: 'term_mentor_1',
      runId: firstId,
      type: 'question',
      subject: 'plan-gate',
      body: 'ready for review'
    })
    const m2 = h.db.insertMessage({
      from: 'term_mentor_1',
      to: COORD,
      runId: firstId,
      type: 'status',
      subject: 'Re: plan-gate',
      body: 'go'
    })
    h.db.insertMessage({
      from: 'term_worker_2',
      to: 'term_mentor_2',
      runId: second.id,
      type: 'status',
      subject: 'other run message'
    })

    // Unbind clears coordinator_handle so orchestration.check returns consumer_fenced.
    expect(
      await h.call('orchestration.runUnbind', { run: firstId, from: COORD }, COORD)
    ).toMatchObject({ ok: true })
    expect(
      await h.call('orchestration.check', { terminal: COORD, run: firstId, all: true }, COORD)
    ).toMatchObject({ ok: false })

    const before = h.db.getInbox(1000)
    h.nudge.mockClear()

    const history = resultOf(await h.call('orchestration.inbox', { run: firstId, limit: 100 }))
    expect(history).toMatchObject({
      count: 2,
      filter: { mode: 'run', runId: firstId },
      messages: [
        { id: m2.id, read: 0 },
        { id: m1.id, read: 0 }
      ]
    })
    expect(h.db.getInbox(1000)).toEqual(before)
    expect(h.nudge).not.toHaveBeenCalled()

    const filtered = resultOf(
      await h.call('orchestration.inbox', {
        run: firstId,
        terminal: 'term_mentor_1',
        limit: 100
      })
    )
    expect(filtered).toMatchObject({
      count: 1,
      messages: [{ id: m1.id }]
    })
  })

  it('rejects invalid run history arguments', async () => {
    const run = await h.create()
    for (const params of [
      { run: '   ' },
      { run, pending: true },
      ...[0, -1, 1.5].map((limit) => ({ run, limit }))
    ]) {
      expect(await h.call('orchestration.inbox', params)).toMatchObject({ ok: false })
    }
  })
})
