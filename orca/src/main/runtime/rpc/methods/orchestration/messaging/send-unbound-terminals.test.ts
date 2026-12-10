import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOrchestrationRpcHarness } from '../rpc-test-harness'

describe('orchestration.send between terminals in no Run', () => {
  const h = createOrchestrationRpcHarness()
  afterEach(() => h.cleanup())

  it('delivers terminal-to-terminal mail when neither terminal is in a Run', async () => {
    // Two plain panes and `send --to <handle>`: the first command the guide teaches. #19542
    // refused this with a bare "Run is required"; it files under the unbound Run instead.
    const { db, runtime, ctx } = h.setup(false)
    vi.spyOn(runtime, 'getTerminalPaneKey').mockImplementation((handle) =>
      handle === 'term_a' ? 'tab_a:leaf_a' : handle === 'term_b' ? 'tab_b:leaf_b' : null
    )
    vi.spyOn(runtime, 'deliverPendingMessagesForHandle').mockImplementation(() => {})

    const result = (await h.call(
      'orchestration.send',
      { from: 'term_a', to: 'term_b', subject: 'hello from no Run' },
      ctx
    )) as {
      message: { id: string; run_id: string; to_handle: string; delivered_at: string | null }
      delivery?: string
      nextSteps?: string[]
      warnings?: { code: string; recipient: string; message: string }[]
    }

    expect(result.message).toMatchObject({ run_id: 'run_unbound', to_handle: 'term_b' })
    // Why (#235): a bare terminal has no pointer channel, so the receipt must not let
    // `accepted` read as "delivered" — nothing nudges the pane and delivered_at stays NULL even
    // after the recipient consumes the row.
    expect(result.message.delivered_at).toBeNull()
    expect(result.delivery).toBe('enqueue_only')
    expect(result.nextSteps).toEqual([
      expect.stringContaining('orca orchestration check --terminal term_b'),
      expect.stringContaining('resend to `run:<id>`')
    ])
    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: 'legacy_terminal_recipient',
        recipient: 'term_b',
        message: expect.stringContaining('Nothing nudges that pane')
      })
    ])
    expect(result.warnings?.[0]?.message).toContain('`check --peek` returns unread mail only')
    expect(result.warnings?.[0]?.message).toContain('`check --all`')
    expect(db.getRun('run_unbound')).toMatchObject({ legacy: 0 })
    expect(db.getUnreadMessages('term_b').map((row) => row.id)).toEqual([result.message.id])
    const checked = (await h.call('orchestration.check', { terminal: 'term_b' }, ctx)) as {
      messages: { id: string }[]
    }
    expect(checked.messages.map((row) => row.id)).toEqual([result.message.id])
    // Consuming the mail sets read, not delivered: the pointer channel never ran.
    expect(db.getMessageById(result.message.id)).toMatchObject({
      read: 1,
      delivered_at: null
    })
  })
})
