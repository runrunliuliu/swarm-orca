import { translate } from '@/i18n/i18n'
import { createBotTab } from '@/components/bot/bot-tab-actions'

/** Answers main-process `bot.tab.create` RPC requests by running the ordinary
 *  BOT launch flow; the new tab always starts unbound. */
export function registerBotRequestIpcBridge(unsubs: (() => void)[]): void {
  const onRequest = window.api.ui?.onRequestBotTabCreate
  const reply = window.api.ui?.replyBotTabCreate
  if (!onRequest || !reply) {
    return
  }
  unsubs.push(
    onRequest(async (data) => {
      try {
        const result = await createBotTab({ prompt: data.prompt })
        if (result.status === 'created') {
          reply({ requestId: data.requestId, tabId: result.tab.id })
          return
        }
        reply({
          requestId: data.requestId,
          error:
            result.target.detail ??
            translate(
              'auto.hooks.ipcEvents.botUnavailable',
              'No usable BOT agent is available on this host'
            )
        })
      } catch (error) {
        reply({ requestId: data.requestId, error: String(error) })
      }
    })
  )
}
