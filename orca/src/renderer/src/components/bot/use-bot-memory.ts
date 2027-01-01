import { useEffect, useRef, useState } from 'react'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { findRegisteredTerminalTab } from '@/runtime/sync-runtime-graph/graph-state'
import { SYNC_FIT_PANES_EVENT } from '@/constants/terminal'

export function botTerminal(tabId: string) {
  const manager = findRegisteredTerminalTab(tabId, BOT_WORKTREE_ID)?.tab.getManager()
  return (manager?.getActivePane() ?? manager?.getPanes()[0])?.terminal
}

export function terminalExcerpt(tabId: string): string {
  const buffer = botTerminal(tabId)?.buffer.active
  if (!buffer) {
    return ''
  }
  const lines: string[] = []
  for (let i = Math.max(0, buffer.length - 1000); i < buffer.length; i++) {
    lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
  }
  return lines.join('\n').trim().slice(-64000)
}

export function useBotMemoryPanel(isActive: boolean) {
  const [memoryOpen, setMemoryOpen] = useState(false)
  const tasksRef = useRef<() => void>(null)
  useEffect(() => {
    if (!isActive) {
      return
    }
    const frame = requestAnimationFrame(() => window.dispatchEvent(new Event(SYNC_FIT_PANES_EVENT)))
    return () => cancelAnimationFrame(frame)
  }, [memoryOpen, isActive])
  return {
    header: { memoryOpen, tasksRef, onToggleMemory: () => setMemoryOpen((open) => !open) },
    create: () => tasksRef.current?.()
  }
}
