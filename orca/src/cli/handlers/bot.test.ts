import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const callMock = vi.fn()

vi.mock('../format', () => ({ printResult: vi.fn() }))

import { BOT_HANDLERS } from './bot'
import { RuntimeClientError } from '../runtime-client'

const TAB_ID = 'bot-tab-1'

function ctx(flags: [string, string | boolean][]) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot handlers only read flags, client.call, cwd and json; the remaining HandlerContext fields are unused.
  return {
    flags: new Map<string, string | boolean>(flags),
    client: { call: callMock },
    cwd: '/tmp',
    json: true
  } as never
}

describe('bot CLI handlers', () => {
  beforeEach(() => {
    callMock.mockReset()
    callMock.mockResolvedValue({ result: { current: null } })
    process.env.ORCA_TAB_ID = TAB_ID
  })
  afterEach(() => {
    delete process.env.ORCA_TAB_ID
  })

  it('runs task status against bot.context with the env tab id', async () => {
    await BOT_HANDLERS['bot task status'](ctx([]))
    expect(callMock).toHaveBeenCalledWith('bot.context', {
      tabId: TAB_ID,
      action: { kind: 'status' }
    })
  })

  it('creates a task with title, goal and context-file tail', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orca-bot-cli-'))
    const file = path.join(dir, 'notes.md')
    writeFileSync(file, `head\n${'x'.repeat(70000)}tail-content`)
    await BOT_HANDLERS['bot task create'](
      ctx([
        ['title', 'Incident review'],
        ['goal', 'Summarize the outage'],
        ['context-file', file]
      ])
    )
    const action = callMock.mock.calls[0]?.[1].action
    expect(action).toMatchObject({
      kind: 'create',
      title: 'Incident review',
      goal: 'Summarize the outage'
    })
    const conversation: string = action.conversation
    expect(conversation.length).toBeLessThanOrEqual(64000)
    expect(conversation.endsWith('tail-content')).toBe(true)
  })

  it('binds a task by id', async () => {
    await BOT_HANDLERS['bot task bind'](ctx([['task', '20261230-x-a1b2c3d4']]))
    expect(callMock).toHaveBeenCalledWith('bot.context', {
      tabId: TAB_ID,
      action: { kind: 'bind', taskId: '20261230-x-a1b2c3d4' }
    })
  })

  it('creates a clean bot tab with an optional prompt', async () => {
    callMock.mockResolvedValue({ result: { tabId: 'new-tab' } })
    await BOT_HANDLERS['bot tab create'](ctx([['prompt', 'New topic']]))
    expect(callMock).toHaveBeenCalledWith('bot.tab.create', {
      tabId: TAB_ID,
      prompt: 'New topic'
    })
  })

  it('refuses to run without ORCA_TAB_ID', async () => {
    delete process.env.ORCA_TAB_ID
    await expect(BOT_HANDLERS['bot task status'](ctx([]))).rejects.toBeInstanceOf(
      RuntimeClientError
    )
    expect(callMock).not.toHaveBeenCalled()
  })
})
