import React from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/**
 * A focusable `?` that carries a static contract note (design §2.2, #204).
 *
 * The note lives in the tooltip, not in the primary content: protocol disclaimers are useful once
 * and then only clutter the stream an operator is actually reading. Radix opens the same content on
 * hover *and* on keyboard focus, which a bare `title` attribute cannot do.
 */
export function InfoHint({
  label,
  text,
  className
}: {
  /** Accessible name of the trigger; also the button's announced label. */
  label: string
  /** The note itself. Static explanatory text only — never live state. */
  text: string
  className?: string
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-info-hint=""
          className={cn(
            'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-border/60 text-[10px] leading-none text-muted-foreground outline-none hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
            className
          )}
        >
          <span aria-hidden="true">?</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        {text}
      </TooltipContent>
    </Tooltip>
  )
}
