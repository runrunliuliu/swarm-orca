import type { UISlice, UISliceGet, UISliceSet } from './ui-slice-contract'
import { createUiBotBriefingActions } from './ui-slice-bot-briefing-actions'
import { BOT_DRAWER_MAX_WIDTH, BOT_DRAWER_MIN_WIDTH } from '../../../../../shared/constants'
import { rewindHistoryIndexPastView } from '../worktree-nav-history'
import {
  captureBotReturnFocus,
  restoreBotReturnFocus
} from '../../../components/bot/bot-view-focus'

export function createUiViewActions(set: UISliceSet, get: UISliceGet): Partial<UISlice> {
  return {
    previousViewBeforeAutoEvolve: 'terminal',
    autoEvolveNavigation: { view: 'overview', nonce: 0 },
    openAutoEvolvePage: (navigation = { view: 'overview' }) => {
      get().recordViewVisit('auto-evolve')
      set((state) => ({
        activeView: 'auto-evolve',
        previousViewBeforeAutoEvolve:
          state.activeView === 'auto-evolve' ? state.previousViewBeforeAutoEvolve : state.activeView,
        autoEvolveNavigation: { ...navigation, nonce: state.autoEvolveNavigation.nonce + 1 }
      }))
    },
    closeAutoEvolvePage: (view) =>
      set((state) => ({
        activeView: view ?? state.previousViewBeforeAutoEvolve,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'auto-evolve')
      })),
    openActivityPage: () => {
      set((state) => ({
        activeView: 'activity',
        previousViewBeforeActivity:
          state.activeView === 'activity' ? state.previousViewBeforeActivity : state.activeView
      }))
    },
    closeActivityPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeActivity
      })),
    selectedAutomationId: null,
    setSelectedAutomationId: (id) => set({ selectedAutomationId: id }),
    pendingAutomationRunNavigation: null,
    setPendingAutomationRunNavigation: (navigation) =>
      set({ pendingAutomationRunNavigation: navigation }),
    openAutomationsPage: () => {
      get().recordViewVisit('automations')
      set((state) => ({
        activeView: 'automations',
        previousViewBeforeAutomations:
          state.activeView === 'automations'
            ? state.previousViewBeforeAutomations
            : state.activeView
      }))
    },
    closeAutomationsPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeAutomations,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'automations')
      })),
    openSpacePage: () => {
      get().recordFeatureInteraction?.('workspace-cleanup')
      set((state) => ({
        activeView: 'space',
        previousViewBeforeSpace:
          state.activeView === 'space' ? state.previousViewBeforeSpace : state.activeView
      }))
    },
    closeSpacePage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeSpace
      })),
    openSkillsPage: () => {
      get().recordViewVisit('skills')
      set((state) => ({
        activeView: 'skills',
        previousViewBeforeSkills:
          state.activeView === 'skills' ? state.previousViewBeforeSkills : state.activeView
      }))
    },
    closeSkillsPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeSkills,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'skills')
      })),
    openSkillShare: (shareId) => {
      get().recordViewVisit('skills')
      set((state) => ({
        activeView: 'skills',
        previousViewBeforeSkills:
          state.activeView === 'skills' ? state.previousViewBeforeSkills : state.activeView,
        pendingSkillShareId: shareId
      }))
    },
    clearPendingSkillShare: () => set({ pendingSkillShareId: null }),
    openSkillsSharedLinks: () => {
      get().recordViewVisit('skills')
      set((state) => ({
        activeView: 'skills',
        previousViewBeforeSkills:
          state.activeView === 'skills' ? state.previousViewBeforeSkills : state.activeView,
        pendingSkillsSharedView: true
      }))
    },
    clearPendingSkillsSharedView: () => set({ pendingSkillsSharedView: false }),
    openArtifactsPage: () => {
      get().recordViewVisit('artifacts')
      set((state) => ({
        activeView: 'artifacts',
        previousViewBeforeArtifacts:
          state.activeView === 'artifacts' ? state.previousViewBeforeArtifacts : state.activeView
      }))
    },
    closeArtifactsPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeArtifacts,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'artifacts')
      })),
    openRunsPage: () => {
      get().recordViewVisit('runs')
      set((state) => ({
        activeView: 'runs',
        previousViewBeforeRuns:
          state.activeView === 'runs' ? state.previousViewBeforeRuns : state.activeView
      }))
    },
    closeRunsPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeRuns,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'runs')
      })),
    openStatsPage: () => {
      get().recordViewVisit('stats')
      set((state) => ({
        activeView: 'stats',
        previousViewBeforeStats:
          state.activeView === 'stats' ? state.previousViewBeforeStats : state.activeView
      }))
    },
    closeStatsPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeStats,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'stats')
      })),
    openQuotaRoutingPage: () => {
      get().recordViewVisit('quota-routing')
      set((state) => ({
        activeView: 'quota-routing',
        previousViewBeforeQuotaRouting:
          state.activeView === 'quota-routing'
            ? state.previousViewBeforeQuotaRouting
            : state.activeView
      }))
    },
    closeQuotaRoutingPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeQuotaRouting,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'quota-routing')
      })),
    openMobilePage: () =>
      set((state) => ({
        activeView: 'mobile',
        previousViewBeforeMobile:
          state.activeView === 'mobile' ? state.previousViewBeforeMobile : state.activeView
      })),
    closeMobilePage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeMobile
      })),
    openBotPage: () => {
      get().recordViewVisit('bot')
      set((state) => ({
        activeView: 'bot',
        previousViewBeforeBot: state.activeView === 'bot' ? state.previousViewBeforeBot : state.activeView,
        botViewMode: 'fullscreen',
        botDrawerOpen: false
      }))
    },
    closeBotPage: () =>
      set((state) => ({
        activeView: state.previousViewBeforeBot,
        worktreeNavHistoryIndex: rewindHistoryIndexPastView(state, 'bot')
      })),
    toggleBotView: () => {
      const state = get()
      if (state.activeView === 'bot') {
        state.closeBotPage()
        restoreBotReturnFocus()
        return
      }
      if (state.botDrawerOpen) {
        set({ botDrawerOpen: false })
        restoreBotReturnFocus()
        return
      }
      captureBotReturnFocus(state)
      if (state.botViewMode === 'drawer') {
        set({ botDrawerOpen: true })
      } else {
        state.openBotPage()
      }
    },
    setBotViewPresentation: (presentation) => {
      const state = get()
      if (presentation === 'fullscreen') {
        if (state.activeView !== 'bot') {
          captureBotReturnFocus(state)
          state.openBotPage()
        }
        set({ botViewMode: 'fullscreen', botDrawerOpen: false })
        return
      }
      if (presentation === 'drawer') {
        if (state.activeView === 'bot') {
          // Dock the already-mounted BOT surface beside the project view.
          set((s) => ({
            activeView: s.previousViewBeforeBot,
            worktreeNavHistoryIndex: rewindHistoryIndexPastView(s, 'bot'),
            botViewMode: 'drawer',
            botDrawerOpen: true
          }))
          return
        }
        if (!state.botDrawerOpen) {
          captureBotReturnFocus(state)
        }
        set({ botViewMode: 'drawer', botDrawerOpen: true })
        return
      }
      if (state.activeView === 'bot') {
        state.closeBotPage()
        restoreBotReturnFocus()
      } else if (state.botDrawerOpen) {
        set({ botDrawerOpen: false })
        restoreBotReturnFocus()
      }
    },
    setBotDrawerWidth: (width) =>
      set({
        botDrawerWidth: Math.min(
          BOT_DRAWER_MAX_WIDTH,
          Math.max(BOT_DRAWER_MIN_WIDTH, Math.round(width))
        )
      }),
    setNewWorkspaceDraft: (draft) => set({ newWorkspaceDraft: draft }),
    clearNewWorkspaceDraft: () => set({ newWorkspaceDraft: null }),
    ...createUiBotBriefingActions(set)
  }
}
