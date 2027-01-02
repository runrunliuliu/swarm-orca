import { translate } from '@/i18n/i18n'
import { createBotTab, restartBotTab, closeBotTabNow } from '@/components/bot/bot-tab-actions'
import { relayBotTab } from '@/components/bot/bot-tab-relay'
import type { BotUnavailableTarget } from '@/components/bot/bot-launch-target'

type BotTabReply = {
  requestId: string
  status?: string
  tabId?: string
  detail?: string
  reason?: string
  error?: string
}

function unavailableDetail(target: BotUnavailableTarget): string {
  return (
    target.detail ??
    translate(
      'auto.hooks.ipcEvents.botUnavailable',
      'No usable BOT agent is available on this host'
    )
  )
}

/** Answers main-process `bot.*` RPC requests by running the ordinary BOT
 *  launch flows; remote (paired web / mobile) callers get the same behavior
 *  the desktop BOT view has. */
export function registerBotRequestIpcBridge(unsubs: (() => void)[]): void {
  const onCreate = window.api.ui?.onRequestBotTabCreate
  const replyCreate = window.api.ui?.replyBotTabCreate
  if (onCreate && replyCreate) {
    unsubs.push(
      onCreate(async (data) => {
        try {
          const result = await createBotTab({
            ...(data.prompt ? { prompt: data.prompt } : {}),
            ...(data.agent ? { agent: data.agent } : {}),
            ...(data.cwd ? { cwd: data.cwd } : {})
          })
          if (result.status === 'created') {
            replyCreate({ requestId: data.requestId, tabId: result.tab.id })
            return
          }
          replyCreate({
            requestId: data.requestId,
            error: unavailableDetail(result.target)
          })
        } catch (error) {
          replyCreate({ requestId: data.requestId, error: String(error) })
        }
      })
    )
  }

  const onRestart = window.api.ui?.onRequestBotTabRestart
  const replyRestart = window.api.ui?.replyBotTabRestart
  if (onRestart && replyRestart) {
    unsubs.push(
      onRestart(async (data) => {
        const reply = (patch: Omit<BotTabReply, 'requestId'>): void =>
          replyRestart({ requestId: data.requestId, ...patch })
        try {
          const result = await restartBotTab(data.tabId)
          if (result.status === 'restarted') {
            reply({ status: 'created', tabId: result.tab.id })
          } else if (result.status === 'unavailable') {
            reply({ status: 'unavailable', detail: unavailableDetail(result.target) })
          } else {
            reply({ status: 'failed' })
          }
        } catch (error) {
          reply({ status: 'failed', detail: String(error) })
        }
      })
    )
  }

  const onRelay = window.api.ui?.onRequestBotTabRelay
  const replyRelay = window.api.ui?.replyBotTabRelay
  if (onRelay && replyRelay) {
    unsubs.push(
      onRelay(async (data) => {
        const reply = (patch: Omit<BotTabReply, 'requestId'>): void =>
          replyRelay({ requestId: data.requestId, ...patch })
        try {
          const result = await relayBotTab(data.tabId, {
            ...(data.agent ? { agent: data.agent } : {}),
            ...(data.closeSource !== undefined ? { closeSource: data.closeSource } : {})
          }).start()
          if (result.status === 'relayed') {
            reply(
              result.tab
                ? { status: 'created', tabId: result.tab.id }
                : { status: 'ok' }
            )
          } else if (result.status === 'unavailable') {
            reply({ status: 'unavailable', detail: unavailableDetail(result.target) })
          } else if (result.status === 'task-conflict') {
            reply({ status: 'task-conflict' })
          } else {
            reply({ status: 'failed', reason: result.reason })
          }
        } catch (error) {
          reply({ status: 'failed', detail: String(error) })
        }
      })
    )
  }

  const onClose = window.api.ui?.onRequestBotTabClose
  const replyClose = window.api.ui?.replyBotTabClose
  if (onClose && replyClose) {
    unsubs.push(
      onClose((data) => {
        try {
          closeBotTabNow(data.tabId)
          replyClose({ requestId: data.requestId, status: 'ok' })
        } catch (error) {
          replyClose({ requestId: data.requestId, status: 'failed', detail: String(error) })
        }
      })
    )
  }
}
