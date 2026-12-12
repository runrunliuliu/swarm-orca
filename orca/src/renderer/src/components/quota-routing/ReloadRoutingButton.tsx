import { useEffect, useState } from 'react'
import { Check, Loader2, RefreshCw } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { readIpcErrorMessage } from '@/lib/ipc-error'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

type ReloadState = 'idle' | 'pending' | 'loading' | 'success'

export function ReloadRoutingButton({
  reload,
  onError
}: {
  reload: () => Promise<boolean>
  onError: (message: string | null) => void
}): React.JSX.Element {
  const [state, setState] = useState<ReloadState>('idle')
  const busy = state === 'pending' || state === 'loading'

  useEffect(() => {
    if (state !== 'pending' && state !== 'success') {
      return
    }
    const timer = window.setTimeout(
      () => setState(state === 'pending' ? 'loading' : 'idle'),
      state === 'pending' ? 200 : 1500
    )
    return () => window.clearTimeout(timer)
  }, [state])

  async function handleReload(): Promise<void> {
    onError(null)
    setState('pending')
    try {
      setState((await reload()) ? 'success' : 'idle')
    } catch (error) {
      setState('idle')
      onError(
        readIpcErrorMessage(error) ??
          translate(
            'auto.components.quota-routing.QuotaRoutingPage.reloadFailed',
            'Could not reload routing config.'
          )
      )
    }
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void handleReload()}
          disabled={busy}
          aria-busy={busy}
          aria-live="polite"
          className="h-7 w-28 shrink-0"
        >
          {state === 'loading' ? (
            <>
              <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
              {translate('auto.components.quota-routing.QuotaRoutingPage.reloading', 'Reloading…')}
            </>
          ) : state === 'success' ? (
            <>
              <Check className="size-3 text-status-success" />
              {translate('auto.components.quota-routing.QuotaRoutingPage.reloaded', 'Reloaded')}
            </>
          ) : (
            <>
              <RefreshCw className="size-3" />
              {translate('auto.components.quota-routing.QuotaRoutingPage.reload', 'Reload')}
            </>
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {translate(
          'auto.components.quota-routing.QuotaRoutingPage.reloadTooltip',
          'Re-read agent-quota-routing.json and refresh pool status.'
        )}
      </TooltipContent>
    </Tooltip>
  )
}
