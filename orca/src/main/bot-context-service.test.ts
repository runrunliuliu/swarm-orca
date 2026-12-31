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

  it('broadcasts writes and restores but not doc conflicts or duplicate creates', async () => {
    await runBotContextAction('tab-c', { kind: 'create', title: 'Shared memory' })
    sent.length = 0

    const conflict = await runBotContextAction('tab-c', {
      kind: 'write-doc',
      docKind: 'goal',
      content: 'nope',
      expectedRevision: '0'.repeat(64)
    })
    expect(conflict.docConflict).toBeDefined()
    expect(sent).toEqual([])

    const dup = await runBotContextAction('tab-d', {
      kind: 'create',
      title: 'shared memory'
    })
    expect(dup.duplicateCandidates).toHaveLength(1)
    expect(sent).toEqual([])

    const read = await runBotContextAction('tab-c', { kind: 'read-doc', docKind: 'goal' })
    sent.length = 0
    const written = await runBotContextAction('tab-c', {
      kind: 'write-doc',
      docKind: 'goal',
      content: '# Shared memory\n\nedited',
      expectedRevision: read.doc!.revision
    })
    expect(written.doc?.content).toContain('edited')
    expect(sent).toEqual([{ channel: BOT_CONTEXT_CHANGED_CHANNEL, payload: { tabId: 'tab-c' } }])

    const snaps = await runBotContextAction('tab-c', { kind: 'list-snapshots' })
    sent.length = 0
    await runBotContextAction('tab-c', {
      kind: 'restore-snapshot',
      snapshotId: snaps.snapshots!.at(-1)!.snapshotId
    })
    expect(sent).toEqual([{ channel: BOT_CONTEXT_CHANGED_CHANNEL, payload: { tabId: 'tab-c' } }])
  })
})
