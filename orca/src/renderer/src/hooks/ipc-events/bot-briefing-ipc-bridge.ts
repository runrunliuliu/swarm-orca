import { useAppStore } from '../../store'

function botSurfaceVisible(): boolean {
  const state = useAppStore.getState()
  return state.activeView === 'bot' || state.botDrawerOpen
}

function pullLatest(unread: boolean): void {
  const get = window.api?.app?.getBotBriefing
  if (!get) {
    return
  }
  void get()
    .then((briefing) => {
      if (briefing) {
        useAppStore.getState().applyBotBriefing(briefing, unread && !botSurfaceVisible())
      }
    })
    .catch(() => {})
}

/** Loads the latest BOT daily briefing once and keeps the store in sync when
 *  the main process writes a new one. Unread is session-scoped and only set
 *  while the BOT surface is not on screen. */
export function registerBotBriefingIpcBridge(unsubs: (() => void)[]): void {
  const api = window.api?.app
  if (!api?.getBotBriefing) {
    return
  }
  pullLatest(false)
  const onChanged = api.onBotBriefingChanged
  if (onChanged) {
    unsubs.push(
      onChanged(() => {
        pullLatest(true)
      })
    )
  }
}
