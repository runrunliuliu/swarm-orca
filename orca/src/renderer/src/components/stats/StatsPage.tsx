import { useEffect } from 'react'
import { BarChart3, X } from 'lucide-react'
import { useAppStore } from '@/store'
import { hasVisibleOverlay } from '@/lib/visible-overlay'
import { translate } from '@/i18n/i18n'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { StatsPane } from './StatsPane'

/**
 * Top-level Stats page. StatsPane used to live inside the Settings scroll container; this shell
 * gives it its own header and scroll area so the page works outside Settings without an empty
 * titlebar stripe (see the stacked-titlebar suppression in AppWorkspaceShell).
 */
export default function StatsPage(): React.JSX.Element {
  const closeStatsPage = useAppStore((s) => s.closeStatsPage)

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') {
        return
      }
      // Why: menus and dialogs own Escape before page-level navigation.
      if (hasVisibleOverlay()) {
        return
      }
      const target = event.target
      if (
        target instanceof HTMLElement &&
        target.matches('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
      ) {
        return
      }
      event.preventDefault()
      closeStatsPage()
    }

    // Why: tooltips can consume Escape before bubble listeners see it.
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [closeStatsPage])

  return (
    <main className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="shrink-0 border-b border-border">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-8 py-3">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 rounded-full"
                onClick={closeStatsPage}
                aria-label={translate('auto.components.stats.StatsPage.close', 'Close Token Stats')}
              >
                <X className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {translate('auto.components.stats.StatsPage.closeTooltip', 'Close · Esc')}
            </TooltipContent>
          </Tooltip>
          <div className="mx-1 h-5 w-px bg-border/50" aria-hidden />
          <BarChart3 className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">
            {translate('auto.components.stats.StatsPage.title', 'Token Stats')}
          </h1>
        </div>
      </header>
      <section className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-8 py-6">
          <StatsPane />
        </div>
      </section>
    </main>
  )
}
