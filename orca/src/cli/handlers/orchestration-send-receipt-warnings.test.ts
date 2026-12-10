import { expect, it, vi } from 'vitest'

const callMock = vi.fn()
vi.mock('../format', () => ({ printResult: vi.fn() }))
vi.mock('../selectors', () => ({ getTerminalHandle: vi.fn() }))

import { printResult } from '../format'
import { ORCHESTRATION_HANDLERS } from './orchestration'

async function formatSend(result: unknown): Promise<string> {
  callMock.mockReset().mockResolvedValueOnce({ result })
  await ORCHESTRATION_HANDLERS['orchestration send']({
    flags: new Map([
      ['from', 'term_sender'],
      ['to', 'term_recipient'],
      ['subject', 'ping']
    ]),
    client: { call: callMock },
    cwd: '/workspace',
    json: false
  } as never)
  const printCall = vi.mocked(printResult).mock.calls.at(-1)
  const formatter = printCall?.[2] as (value: unknown) => string
  return formatter(result)
}

it('prints a live terminal-only delivery limitation', async () => {
  const line = await formatSend({
    message: { id: 'msg_1' },
    warnings: [
      {
        code: 'legacy_terminal_recipient',
        recipient: 'term_recipient',
        message: 'term_recipient is live now, but its mailbox is not restart-durable.'
      }
    ]
  })

  expect(line).toBe(
    'Sent msg_1\nWarning: term_recipient is live now, but its mailbox is not restart-durable.'
  )
})

it('prints the enqueue-only receipt with its next steps', async () => {
  // Why (#235): `delivery: 'enqueue_only'` is the machine-readable half; text mode gets the
  // same two exit routes so a human is not left with a warning that only half-describes delivery.
  const line = await formatSend({
    message: { id: 'msg_1' },
    delivery: 'enqueue_only',
    nextSteps: [
      'Recipient side: run `orca orchestration check --terminal term_recipient` to read the queued mail.',
      'Sender side: bind that pane to a Run and resend to `run:<id>`.'
    ],
    warnings: [
      {
        code: 'legacy_terminal_recipient',
        recipient: 'term_recipient',
        message: 'term_recipient is a live terminal-only mailbox. Nothing nudges that pane.'
      }
    ]
  })

  expect(line).toBe(
    [
      'Sent msg_1',
      'Warning: term_recipient is a live terminal-only mailbox. Nothing nudges that pane.',
      'Next step: Recipient side: run `orca orchestration check --terminal term_recipient` to read the queued mail.',
      'Next step: Sender side: bind that pane to a Run and resend to `run:<id>`.'
    ].join('\n')
  )
})

it('shows partial fan-out omissions without hiding delivered recipients', async () => {
  const line = await formatSend({
    messages: [{ id: 'msg_1' }],
    recipients: 1,
    warnings: [
      {
        code: 'recipient_unreachable',
        recipient: 'term_gone',
        message: 'Terminal term_gone has no live pane or durable mailbox.'
      }
    ]
  })

  expect(line).toBe(
    'Sent 1 messages to 1 recipients\nWarning: Terminal term_gone has no live pane or durable mailbox.'
  )
})

it('prints delivery limitations on relayed receipts', async () => {
  const line = await formatSend({
    relay: {
      messageId: 'relay_1',
      sequence: 1,
      dispatchId: 'ctx_remote',
      destination: 'worker',
      accepted: true
    },
    warnings: [
      {
        code: 'legacy_terminal_recipient',
        recipient: 'term_remote',
        message: 'term_remote is reachable through a compatibility address.'
      }
    ]
  })

  expect(line).toBe(
    'Queued relay_1 for worker Dispatch ctx_remote\nWarning: term_remote is reachable through a compatibility address.'
  )
})

it('leaves a canonical receipt unchanged', async () => {
  await expect(formatSend({ message: { id: 'msg_1' } })).resolves.toBe('Sent msg_1')
})
