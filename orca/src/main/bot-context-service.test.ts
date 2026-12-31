import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const HOME_DIR = mkdtempSync(path.join(tmpdir(), 'orca-bot-context-service-test-'))
const sent: { channel: string; payload: unknown }[] = []

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => HOME_DIR) },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => sent.push({ channel, payload })
        }
      }
    ])
  }
}))

vi.mock('./ipc/filesystem-auth', () => ({
  authorizeExternalPath: vi.fn()
}))

import {
  getBotContextStore,
  resetBotContextStoreForTests,
  runBotContextAction
} from './bot-context-service'
import { BOT_CONTEXT_CHANGED_CHANNEL } from '../shared/bot-context'

describe('bot-context-service', () => {
  beforeEach(() => {
    sent.length = 0
    resetBotContextStoreForTests()
  })
  afterEach(() => {
    resetBotContextStoreForTests()
  })

  it('shares one store between callers and broadcasts only mutating kinds', async () => {
    const store = await getBotContextStore()
    expect(await getBotContextStore()).toBe(store)

    await runBotContextAction('tab-a', { kind: 'status' })
    expect(sent).toEqual([])

    const created = await runBotContextAction('tab-a', { kind: 'create', title: 'Shared task' })
    expect(created.current?.title).toBe('Shared task')
    expect(sent).toEqual([{ channel: BOT_CONTEXT_CHANGED_CHANNEL, payload: { tabId: 'tab-a' } }])

    const goalPath = path.join(
      HOME_DIR,
      '.orca',
      'bot',
      'tasks',
      created.current!.taskId,
      'GOAL.md'
    )
    expect(readFileSync(goalPath, 'utf8')).toContain('# Shared task')

    sent.length = 0
    await runBotContextAction('tab-a', { kind: 'snapshot' })
    expect(sent).toEqual([{ channel: BOT_CONTEXT_CHANGED_CHANNEL, payload: { tabId: 'tab-a' } }])
  })
})
