import type { TaskPageComposerActionsModel } from '@/components/use-task-page-composer-actions'
import { useState } from 'react'
import { translate } from '@/i18n/i18n'
import { Button } from '@/components/ui/button'
import { TaskListView } from './TaskListView'
import { TaskPageListChrome } from './ListChrome'
import { TaskPageContent } from './Content'

/** The padded column the list card lives in. The rendered harness imports this
 *  constant so a fixture cannot drift from the page. */
export const TASK_PAGE_COLUMN_CLASS =
  'mx-auto flex min-h-0 min-w-0 w-full flex-1 flex-col px-5 pt-1.5 pb-4 md:px-8 md:pt-1.5 md:pb-5'

export function TaskPageFrame({
  model
}: {
  model: TaskPageComposerActionsModel
}): React.JSX.Element | null {
  const [all, setAll] = useState(true)
  // Why per source: a query typed for one provider means nothing to another;
  // keeping them separate avoids carrying a stale filter across a tab switch
  // without resetting state in an effect.
  const [searches, setSearches] = useState<Record<string, string>>({})
  const search = searches[model.taskSource] ?? ''
  const setSearch = (query: string): void =>
    setSearches((previous) => ({ ...previous, [model.taskSource]: query }))
  const available =
    !model.taskPageListChromeHidden &&
    ((model.taskSource === 'github' && model.githubMode === 'items') ||
      (model.taskSource === 'gitlab' && model.gitlabView !== 'todos') ||
      (model.taskSource === 'linear' && model.linearConnected && model.linearMode === 'issues') ||
      (model.taskSource === 'jira' && model.jiraConnected))
  const views = [
    {
      id: 'all',
      label: translate('auto.components.TaskPage.groups.all', 'All tasks'),
      selected: all,
      select: () => setAll(true)
    },
    {
      id: 'provider',
      label: translate('auto.components.TaskPage.groups.provider', 'Provider list'),
      selected: !all,
      select: () => setAll(false)
    }
  ]
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Why: pt-1.5 (6px) aligns this 32px icon cluster's center with the sidebar Tasks row, 22px below the titlebar. */}
      <div className={TASK_PAGE_COLUMN_CLASS}>
        <TaskPageListChrome
          model={model}
          search={available && all ? { search, setSearch } : undefined}
          tabs={
            available &&
            views.map((view) => (
              <Button
                key={view.id}
                size="sm"
                variant={view.selected ? 'secondary' : 'ghost'}
                aria-pressed={view.selected}
                onClick={view.select}
              >
                {view.label}
              </Button>
            ))
          }
        />
        {available && all ? (
          <TaskListView model={model} search={search} key={model.taskSource} />
        ) : (
          <TaskPageContent model={model} />
        )}
      </div>
    </div>
  )
}
