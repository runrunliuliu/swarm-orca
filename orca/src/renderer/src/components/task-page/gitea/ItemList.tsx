import type { TaskPageComposerActionsModel } from '../../use-task-page-composer-actions'
import { translate } from '@/i18n/i18n'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { ArrowRight, ExternalLink } from 'lucide-react'

export function TaskPageGiteaItemList({
  model
}: {
  model: TaskPageComposerActionsModel
}): React.JSX.Element {
  const {
    giteaItems,
    giteaLoading,
    giteaError,
    selectedRepos,
    setGiteaDialogItem,
    handleUseGiteaItem
  } = model

  return (
    <div className="flex min-h-0 max-h-full flex-col rounded-md border border-t-0 border-border/50 bg-muted/50 overflow-hidden rounded-t-none shadow-sm">
      <div className="flex-none grid grid-cols-[80px_minmax(0,3fr)_120px_110px_50px] gap-3 border-b border-border/50 px-3 py-2 text-[10px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
        <span>{translate('auto.components.TaskPage.eb10c32872', 'ID')}</span>
        <span>{translate('auto.components.TaskPage.16cba35bee', 'Title')}</span>
        <span>{translate('auto.components.TaskPage.giteaState', 'State')}</span>
        <span>{translate('auto.components.TaskPage.f362667d55', 'Updated')}</span>
        <span />
      </div>
      <div className="min-h-0 flex-initial overflow-y-auto scrollbar-sleek">
        {giteaError ? (
          <div className="border-b border-border px-4 py-4 text-sm text-destructive">
            {giteaError}
          </div>
        ) : null}
        {giteaLoading && giteaItems.length === 0 ? (
          <div className="divide-y divide-border/50">
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="grid w-full gap-3 px-3 py-2 grid-cols-[80px_minmax(0,3fr)_120px_110px_50px]"
              >
                <div className="h-4 w-14 animate-pulse rounded bg-muted/70" />
                <div className="h-4 w-3/5 animate-pulse rounded bg-muted/70" />
                <div className="h-3 w-16 animate-pulse rounded bg-muted/60" />
                <div className="h-3 w-20 animate-pulse rounded bg-muted/60" />
                <div />
              </div>
            ))}
          </div>
        ) : null}
        {!giteaLoading && giteaItems.length === 0 && !giteaError ? (
          <div className="px-4 py-12 text-center">
            <p className="text-base font-medium text-foreground">
              {selectedRepos.length === 0
                ? translate('auto.components.TaskPage.giteaNoRepoTitle', 'No repositories selected')
                : translate('auto.components.TaskPage.giteaEmptyTitle', 'No Gitea / Forgejo issues')}
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              {selectedRepos.length === 0
                ? translate(
                    'auto.components.TaskPage.giteaNoRepoDesc',
                    'Select a repository with a Gitea or Forgejo remote to browse issues.'
                  )
                : translate(
                    'auto.components.TaskPage.giteaEmptyDesc',
                    'Try changing the filter or creating a new issue.'
                  )}
            </p>
          </div>
        ) : null}
        <div className="divide-y divide-border/50">
          {giteaItems.map((item) => (
            <div
              role="button"
              tabIndex={0}
              key={`${item.repoId ?? ''}:${item.number}`}
              onClick={() => setGiteaDialogItem(item)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) {
                  return
                }
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  setGiteaDialogItem(item)
                }
              }}
              className="grid w-full cursor-pointer items-center gap-3 px-3 py-2 text-left grid-cols-[80px_minmax(0,3fr)_120px_110px_50px] hover:bg-muted/50"
            >
              <span className="font-mono text-xs text-muted-foreground">#{item.number}</span>
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate text-sm">{item.title}</span>
                {item.labels.slice(0, 3).map((label) => (
                  <span
                    key={label.id}
                    className="shrink-0 rounded border border-border/60 bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                  >
                    {label.name}
                  </span>
                ))}
              </div>
              <span className="text-xs text-muted-foreground capitalize">{item.state}</span>
              <span className="text-xs text-muted-foreground">
                {item.updatedAt ? new Date(item.updatedAt).toLocaleDateString() : ''}
              </span>
              <div className="flex items-center justify-end gap-1">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={(event) => {
                        event.stopPropagation()
                        handleUseGiteaItem(item)
                      }}
                      aria-label={translate(
                        'auto.components.TaskPage.giteaStartWorkspace',
                        'Start workspace from issue #{{value0}}',
                        { value0: item.number }
                      )}
                    >
                      <ArrowRight className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {translate('auto.components.TaskPage.9497f2787c', 'Start workspace')}
                  </TooltipContent>
                </Tooltip>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation()
                    void window.api.shell.openUrl(item.url)
                  }}
                  aria-label={translate(
                    'auto.components.TaskPage.giteaOpenExternal',
                    'Open in Gitea / Forgejo'
                  )}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <ExternalLink className="size-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
