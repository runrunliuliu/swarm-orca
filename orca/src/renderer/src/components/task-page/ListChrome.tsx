import type { TaskPageComposerActionsModel } from '../use-task-page-composer-actions'
import { cn } from '@/lib/utils'
import { TaskPageSourceBar } from './SourceBar'
import { AlertCircle, Plus } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { openNewGitHubIssue } from './github/Filters'
import { TaskPageGitHubModeControls } from './github/ModeControls'
import { TaskPageProviderFilters } from './ProviderFilters'
export function TaskPageListChrome({
  model,
  tabs,
  search
}: {
  model: TaskPageComposerActionsModel
  tabs?: React.ReactNode
  search?: { search: string; setSearch: (query: string) => void }
}): React.JSX.Element | null {
  const { taskSourceAvailabilityNotice, taskPageListChromeHidden } = model
  return (
    <div className={cn('flex-none flex flex-col gap-2', taskPageListChromeHidden && 'hidden')}>
      <section className="flex flex-col gap-2">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1 basis-80">
              <TaskPageSourceBar model={model} tabs={tabs} />
            </div>
            {search && (
              <>
                <div className="relative min-w-0">
                  <Input
                    type="search"
                    ref={model.taskSearchInputRef}
                    value={search.search}
                    onChange={(event) => search.setSearch(event.target.value)}
                    placeholder={translate(
                      'auto.components.TaskPage.groups.search',
                      'Search this page'
                    )}
                    className="h-8"
                  />
                </div>
                {model.taskSource === 'github' && (
                  <Button
                    size="sm"
                    disabled={!model.newIssueTargetRepo}
                    onClick={() => openNewGitHubIssue(model)}
                  >
                    <Plus />
                    {translate('auto.components.TaskPage.groups.new', 'New issue')}
                  </Button>
                )}
              </>
            )}
          </div>

          {taskSourceAvailabilityNotice ? (
            <div
              role="status"
              className="flex max-w-3xl items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              title={taskSourceAvailabilityNotice.title}
            >
              <AlertCircle className="size-3.5 flex-none" />
              <span className="min-w-0 truncate">{taskSourceAvailabilityNotice.label}</span>
            </div>
          ) : null}

          <TaskPageGitHubModeControls model={model} />

          {(!search || model.taskSource !== 'github') && <TaskPageProviderFilters model={model} />}
        </div>
      </section>
    </div>
  )
}
