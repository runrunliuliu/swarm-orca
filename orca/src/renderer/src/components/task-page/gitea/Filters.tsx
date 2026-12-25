import type { TaskPageComposerActionsModel } from '../../use-task-page-composer-actions'
import { cn } from '@/lib/utils'
import TaskProjectSourceCombobox from '@/components/task-project-source-combobox'
import { normalizeTaskRepoSelection } from '@/components/task-page-default-repo-selection'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LoaderCircle, Plus, RefreshCw, Search } from 'lucide-react'

const STATE_OPTIONS = [
  { id: 'open', label: 'Open' },
  { id: 'closed', label: 'Closed' },
  { id: 'all', label: 'All' }
] as const

export function TaskPageGiteaFilters({
  model
}: {
  model: TaskPageComposerActionsModel
}): React.JSX.Element {
  const {
    updateSettings,
    eligibleRepos,
    repoSelection,
    setRepoSelection,
    taskPickerGroups,
    taskPickerRepos,
    getTaskPickerRepoHostLabel,
    giteaStateFilter,
    setGiteaStateFilter,
    giteaSearchQuery,
    setGiteaSearchQuery,
    giteaLoading,
    setGiteaRefreshNonce,
    setGiteaCreateOpen,
    selectedRepos
  } = model

  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-0 w-full sm:w-[200px]">
          <TaskProjectSourceCombobox
            groups={taskPickerGroups}
            selected={repoSelection}
            getRepoHostLabel={getTaskPickerRepoHostLabel}
            onChange={(next) => {
              const normalized = normalizeTaskRepoSelection(eligibleRepos, next)
              setRepoSelection(normalized)
              void updateSettings({ defaultRepoSelection: [...normalized] }).catch(() => {
                toast.error(
                  translate(
                    'auto.components.TaskPage.dfd72673e7',
                    'Failed to save project selection.'
                  )
                )
              })
            }}
            onSelectAll={() => {
              const allIds = new Set(taskPickerRepos.map((r) => r.id))
              setRepoSelection(allIds)
              void updateSettings({ defaultRepoSelection: null }).catch(() => {
                toast.error(
                  translate(
                    'auto.components.TaskPage.dfd72673e7',
                    'Failed to save project selection.'
                  )
                )
              })
            }}
            triggerClassName="h-8 w-full rounded-md border border-border/50 bg-muted/50 px-2 text-xs font-medium shadow-sm transition hover:bg-muted/50 focus:ring-2 focus:ring-ring/20 focus:outline-none"
          />
        </div>
        <div className="relative min-w-[180px] flex-1 max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={giteaSearchQuery}
            onChange={(event) => setGiteaSearchQuery(event.target.value)}
            placeholder={translate(
              'auto.components.TaskPage.giteaSearchPlaceholder',
              'Search Gitea / Forgejo issues...'
            )}
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>
      <div className="min-w-0 rounded-md rounded-b-none border border-border/50 bg-muted/50 px-3 py-2 shadow-sm">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2">
            {STATE_OPTIONS.map(({ id, label }) => {
              const active = giteaStateFilter === id
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setGiteaStateFilter(id)}
                  className={cn(
                    'rounded-md border px-2 py-1 text-xs transition',
                    active
                      ? 'border-border/50 bg-foreground/90 text-background'
                      : 'border-border/50 bg-transparent text-foreground hover:bg-muted/50'
                  )}
                >
                  {label}
                </button>
              )
            })}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={selectedRepos.length === 0}
              onClick={() => setGiteaCreateOpen(true)}
            >
              <Plus className="size-3.5 mr-1" />
              {translate('auto.components.TaskPage.giteaNewIssue', 'New Issue')}
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => setGiteaRefreshNonce((n) => n + 1)}
                  disabled={giteaLoading}
                  aria-label={translate(
                    'auto.components.TaskPage.giteaRefreshIssues',
                    'Refresh Gitea / Forgejo issues'
                  )}
                  className="border-border/50 bg-transparent hover:bg-muted/50"
                >
                  {giteaLoading ? (
                    <LoaderCircle className="size-4 animate-spin" />
                  ) : (
                    <RefreshCw className="size-4" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6}>
                {translate(
                  'auto.components.TaskPage.giteaRefreshIssues',
                  'Refresh Gitea / Forgejo issues'
                )}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>
    </>
  )
}
