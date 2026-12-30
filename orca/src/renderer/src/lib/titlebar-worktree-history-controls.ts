import type { UISlice } from '@/store/slices/ui'

export function shouldShowWorktreeHistoryControls(activeView: UISlice['activeView']): boolean {
  return (
    activeView === 'terminal' ||
    activeView === 'tasks' ||
    activeView === 'auto-evolve' ||
    activeView === 'automations' ||
    activeView === 'artifacts' ||
    activeView === 'skills' ||
    activeView === 'stats' ||
    activeView === 'quota-routing' ||
    activeView === 'bot'
  )
}
