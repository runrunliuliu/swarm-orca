import { useCallback, useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

export function ConfigPathChip({ configPath }: { configPath: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const fileName = configPath.split(/[\\/]/).pop() || configPath

  const copyPath = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(configPath)
      setCopied(true)
    } catch {
      // Clipboard can be unavailable (permissions, insecure context); the tooltip still shows the path.
    }
  }, [configPath])

  useEffect(() => {
    if (!copied) {
      return
    }
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={() => void copyPath()}
          className="inline-flex max-w-72 items-center gap-1 rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:text-foreground"
          aria-label={translate(
            'auto.components.quota-routing.QuotaRoutingPage.copyConfigPath',
            'Copy config path'
          )}
        >
          <span className="truncate">{fileName}</span>
          {copied ? <Check className="size-3 shrink-0" /> : <Copy className="size-3 shrink-0" />}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {copied
          ? translate('auto.components.quota-routing.QuotaRoutingPage.pathCopied', 'Copied')
          : configPath}
      </TooltipContent>
    </Tooltip>
  )
}
