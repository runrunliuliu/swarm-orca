import { useCallback, useEffect, useState } from 'react'
import { Cpu } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import { translate } from '@/i18n/i18n'
import type { ComputeActionParams, ComputeInvokeMethod } from '../../../../shared/compute-types'
import {
  liveSessionCount,
  parseProvidersResult,
  parseSessionsResult,
  type ComputeInvoke
} from '../right-sidebar/compute-panel-model'

const POLL_INTERVAL_MS = 30_000

function computeInvoke(): ComputeInvoke | null {
  const api = window.api?.compute
  if (!api) {
    return null
  }
  return (method: ComputeInvokeMethod, params?: ComputeActionParams) => api.invoke(method, params)
}

/**
 * Status-bar compute segment (#742 Phase 3): live remote GPU session count
 * across every installed provider; click opens the Compute right-sidebar tab.
 * Renders nothing until at least one provider is installed so hosts without
 * the compute platform pay no status-bar space.
 */
export function ComputeStatusSegment({
  iconOnly
}: {
  iconOnly: boolean
}): React.JSX.Element | null {
  const setRightSidebarOpen = useAppStore((s) => s.setRightSidebarOpen)
  const setRightSidebarTab = useAppStore((s) => s.setRightSidebarTab)
  const [count, setCount] = useState<number | null>(null)
  const [hasProviders, setHasProviders] = useState(false)

  const refresh = useCallback(async () => {
    const invoke = computeInvoke()
    if (!invoke) {
      setCount(null)
      setHasProviders(false)
      return
    }
    const discovery = await invoke('providers')
    if (!discovery.ok) {
      setCount(null)
      setHasProviders(false)
      return
    }
    const { providers } = parseProvidersResult(discovery.result)
    setHasProviders(providers.length > 0)
    if (providers.length === 0) {
      setCount(0)
      return
    }
    const lists = await Promise.all(
      providers.map((provider) => invoke('list', { provider: provider.id }))
    )
    let total = 0
    for (const list of lists) {
      if (list.ok) {
        total += liveSessionCount(parseSessionsResult(list.result))
      }
    }
    setCount(total)
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [refresh])

  if (!hasProviders || count === null) {
    return null
  }

  const label = translate(
    'auto.components.status.bar.ComputeStatusSegment.label',
    'Compute — {{value0}} live GPU {{value1}}',
    {
      value0: count,
      value1:
        count === 1
          ? translate('auto.components.status.bar.ComputeStatusSegment.session', 'session')
          : translate('auto.components.status.bar.ComputeStatusSegment.sessions', 'sessions')
    }
  )

  return (
    <Tooltip delayDuration={150}>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="inline-flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 hover:bg-accent/70"
          aria-label={label}
          data-testid="compute-status-segment"
          onClick={() => {
            setRightSidebarTab('compute')
            setRightSidebarOpen(true)
          }}
        >
          <Cpu className="size-3 text-muted-foreground" />
          {!iconOnly ? (
            <span className="text-[11px] font-medium tabular-nums text-muted-foreground">
              {count}
            </span>
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export default ComputeStatusSegment
