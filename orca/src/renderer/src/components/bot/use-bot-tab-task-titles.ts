import { useCallback, useEffect, useRef, useState } from 'react'
import type { BotContextAction } from '../../../../shared/bot-context'

/**
 * Bound BotTask title per BOT tab, fed by the main-process bot-context store.
 * `status` is read-only for our purposes: it returns `current` for the tab's
 * binding and triggers no renderer-visible broadcast, so this cannot loop.
 * Any `bot-context:changed` broadcast refreshes every live tab because bind /
 * archive events only name one tabId while other tabs can be re-pointed.
 */
export function useBotTabTaskTitles(tabs: readonly { id: string }[]): Record<string, string> {
  const [titles, setTitles] = useState<Record<string, string>>({})
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const fetchedRef = useRef(new Set<string>())
  const sequenceRef = useRef(new Map<string, number>())

  const fetchTab = useCallback((tabId: string) => {
    const botContext = window.api?.app?.botContext
    if (!botContext) {
      return
    }
    const sequence = (sequenceRef.current.get(tabId) ?? 0) + 1
    sequenceRef.current.set(tabId, sequence)
    const action: BotContextAction = { kind: 'status' }
    void botContext(tabId, action)
      .then((context) => {
        if (
          sequenceRef.current.get(tabId) !== sequence ||
          !tabsRef.current.some((tab) => tab.id === tabId)
        ) {
          return
        }
        const title = context.current?.title.trim() ?? ''
        setTitles((previous) => {
          if ((previous[tabId] ?? '') === title) {
            return previous
          }
          const next = { ...previous }
          if (title) {
            next[tabId] = title
          } else {
            delete next[tabId]
          }
          return next
        })
      })
      .catch(() => {})
  }, [])

  // One fetch per tab id; closed tabs drop their cached title.
  useEffect(() => {
    const live = new Set(tabs.map((tab) => tab.id))
    for (const tab of tabs) {
      if (!fetchedRef.current.has(tab.id)) {
        fetchedRef.current.add(tab.id)
        fetchTab(tab.id)
      }
    }
    for (const tabId of fetchedRef.current) {
      if (!live.has(tabId)) {
        fetchedRef.current.delete(tabId)
        sequenceRef.current.delete(tabId)
        setTitles((previous) => {
          if (!(tabId in previous)) {
            return previous
          }
          const next = { ...previous }
          delete next[tabId]
          return next
        })
      }
    }
  }, [tabs, fetchTab])

  useEffect(() => {
    const subscribe = window.api?.app?.onBotContextChanged
    if (!subscribe) {
      return
    }
    return subscribe(() => {
      for (const tab of tabsRef.current) {
        fetchTab(tab.id)
      }
    })
  }, [fetchTab])

  return titles
}
