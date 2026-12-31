import { randomUUID } from 'node:crypto'
import { BrowserWindow, ipcMain } from 'electron'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { BotContextParams, BotTabCreateParams } from '../../../../shared/rpc-contract/bot-params'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { runBotContextAction } from '../../../bot-context-service'
import { defineMethod, InvalidArgumentError } from '../core'

const BOT_TAB_CREATE_TIMEOUT_MS = 15_000

async function assertBotTab(runtime: OrcaRuntimeService, tabId: string): Promise<void> {
  const snapshot = await runtime.listMobileSessionTabs(`id:${BOT_WORKTREE_ID}`)
  const known = snapshot.tabs.some(
    (tab) => tab.id === tabId || ('parentTabId' in tab && tab.parentTabId === tabId)
  )
  if (!known) {
    throw new InvalidArgumentError('tabId does not belong to the BOT workspace')
  }
}

export const BOT_METHODS = [
  defineMethod({
    name: 'bot.context',
    params: BotContextParams,
    handler: async (params, { runtime }) => {
      await assertBotTab(runtime, params.tabId)
      return runBotContextAction(params.tabId, params.action)
    }
  }),
  defineMethod({
    name: 'bot.tab.create',
    params: BotTabCreateParams,
    handler: async (params, { runtime }) => {
      await assertBotTab(runtime, params.tabId)
      const win = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
      if (!win) {
        throw new Error('No renderer window available')
      }
      const requestId = randomUUID()
      const reply = await new Promise<{ tabId?: string; error?: string }>((resolve, reject) => {
        const timer = setTimeout(() => {
          ipcMain.removeListener('bot:tabCreateReply', handler)
          reject(new Error('BOT tab creation timed out'))
        }, BOT_TAB_CREATE_TIMEOUT_MS)
        const handler = (
          event: Electron.IpcMainEvent,
          response: { requestId: string; tabId?: string; error?: string }
        ): void => {
          if (event.sender !== win.webContents || response.requestId !== requestId) {
            return
          }
          clearTimeout(timer)
          ipcMain.removeListener('bot:tabCreateReply', handler)
          if (response.error) {
            reject(new Error(response.error))
          } else {
            resolve(response)
          }
        }
        ipcMain.on('bot:tabCreateReply', handler)
        win.webContents.send('bot:requestTabCreate', {
          requestId,
          prompt: params.prompt
        })
      })
      if (!reply.tabId) {
        throw new Error('BOT tab creation returned no tab')
      }
      return { tabId: reply.tabId }
    }
  })
]
