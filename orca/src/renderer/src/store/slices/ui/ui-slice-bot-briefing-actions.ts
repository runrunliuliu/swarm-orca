import type { BotBriefing } from '../../../../../shared/bot-briefing-types'
import type { UISlice, UISliceSet } from './ui-slice-contract'

export function createUiBotBriefingActions(set: UISliceSet): Partial<UISlice> {
  return {
    botBriefing: null,
    botBriefingUnread: false,
    applyBotBriefing: (briefing: BotBriefing | null, unread: boolean) =>
      set({ botBriefing: briefing, botBriefingUnread: unread }),
    markBotBriefingRead: () => set({ botBriefingUnread: false })
  }
}
