export const BOT_REQUEST_CLOSE_TAB_EVENT = 'orca-bot-request-close-tab'

export type BotRequestCloseTabDetail = {
  tabId: string
}

/** Let the mounted BOT view own its lightweight close confirmation; false means no view handled it. */
export function requestBotTabCloseThroughView(tabId: string): boolean {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') {
    return false
  }
  const event = new CustomEvent<BotRequestCloseTabDetail>(BOT_REQUEST_CLOSE_TAB_EVENT, {
    detail: { tabId },
    cancelable: true
  })
  return window.dispatchEvent(event) === false
}
