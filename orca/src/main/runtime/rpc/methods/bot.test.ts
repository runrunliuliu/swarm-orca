import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eraseRpcMethods, isStreamingMethod, type RpcContext } from '../core'

const { runBotContextActionMock, sendMock, webContents, ipcListeners } = vi.hoisted(() => {
  const sendMock = vi.fn()
  return {
    runBotContextActionMock: vi.fn(),
    sendMock,
    webContents: { send: sendMock },
    ipcListeners: new Map<string, (event: unknown, response: unknown) => void>()
  }
})

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents }]
  },
  ipcMain: {
    on: (channel: string, handler: (event: unknown, response: unknown) => void) => {
      ipcListeners.set(channel, handler)
    },
    removeListener: (channel: string) => {
      ipcListeners.delete(channel)
    }
  }
}))

vi.mock('../../../bot-context-service', () => ({
  runBotContextAction: runBotContextActionMock
}))

import { BOT_METHODS } from './bot'

function method(name: string) {
  const found = eraseRpcMethods(BOT_METHODS).find((candidate) => candidate.name === name)
  if (!found || isStreamingMethod(found)) {
    throw new Error(`Missing ${name} method`)
  }
  return found
}

const BOT_TABS = {
  tabs: [
    { id: 'bot-tab-1', type: 'agent-session' },
    { id: 'leaf-tab', type: 'terminal', parentTabId: 'bot-tab-2' }
  ]
}

function runtimeWithTabs(tabs: unknown = BOT_TABS) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the method under test only calls runtime.listMobileSessionTabs; the remaining runtime surface is unused.
  return {
    listMobileSessionTabs: vi.fn(async () => tabs)
  } as never
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot handlers only read runtime.listMobileSessionTabs; other RpcContext fields are unused.
const CTX_BASE = {} as RpcContext

describe('bot.context RPC method', () => {
  beforeEach(() => {
    runBotContextActionMock.mockReset()
    runBotContextActionMock.mockResolvedValue({ current: null })
  })

  it('rejects a tabId outside the BOT workspace', async () => {
    const ctx = { ...CTX_BASE, runtime: runtimeWithTabs() }
    await expect(
      method('bot.context').handler(
        { tabId: 'other-tab', action: { kind: 'status' } },
        ctx
      )
    ).rejects.toThrow('does not belong to the BOT workspace')
    expect(runBotContextActionMock).not.toHaveBeenCalled()
  })

  it('runs the action for a known agent-session tab and a terminal parent tab', async () => {
    const ctx = { ...CTX_BASE, runtime: runtimeWithTabs() }
    await method('bot.context').handler(
      { tabId: 'bot-tab-1', action: { kind: 'status' } },
      ctx
    )
    await method('bot.context').handler(
      { tabId: 'bot-tab-2', action: { kind: 'bind', taskId: '20261230-x-a1b2c3d4' } },
      ctx
    )
    expect(runBotContextActionMock).toHaveBeenNthCalledWith(1, 'bot-tab-1', { kind: 'status' })
    expect(runBotContextActionMock).toHaveBeenNthCalledWith(2, 'bot-tab-2', {
      kind: 'bind',
      taskId: '20261230-x-a1b2c3d4'
    })
  })
})

describe('bot.tab.create RPC method', () => {
  beforeEach(() => {
    sendMock.mockReset()
    ipcListeners.clear()
  })

  it('asks the renderer for a clean tab and returns its id', async () => {
    sendMock.mockImplementation((_channel: string, payload: { requestId: string }) => {
      ipcListeners.get('bot:tabCreateReply')?.(
        { sender: webContents },
        { requestId: payload.requestId, tabId: 'bot-tab-new' }
      )
    })
    const ctx = { ...CTX_BASE, runtime: runtimeWithTabs() }
    const result = await method('bot.tab.create').handler(
      { tabId: 'bot-tab-1', prompt: 'New topic' },
      ctx
    )
    expect(result).toEqual({ tabId: 'bot-tab-new' })
    expect(sendMock).toHaveBeenCalledWith('bot:requestTabCreate', {
      requestId: expect.any(String),
      prompt: 'New topic'
    })
  })

  it('surfaces the renderer error', async () => {
    sendMock.mockImplementation((_channel: string, payload: { requestId: string }) => {
      ipcListeners.get('bot:tabCreateReply')?.(
        { sender: webContents },
        { requestId: payload.requestId, error: 'no agent' }
      )
    })
    const ctx = { ...CTX_BASE, runtime: runtimeWithTabs() }
    await expect(
      method('bot.tab.create').handler({ tabId: 'bot-tab-1' }, ctx)
    ).rejects.toThrow('no agent')
  })
})
