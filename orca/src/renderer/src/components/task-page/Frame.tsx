import type { TaskPageComposerActionsModel } from '@/components/use-task-page-composer-actions'
import { useEffect, useState } from 'react'
import { translate } from '@/i18n/i18n'
import { Button } from '@/components/ui/button'
import type {
  AutoEvolveReturnLocation,
  AutoEvolveTaskPageNavigation
} from '@/store/slices/ui/ui-slice-contract-core'
import { TaskListView } from './TaskListView'
import { TaskPageListChrome } from './ListChrome'
import { TaskPageContent } from './Content'
import { AutoEvolveCenterPage } from '../auto-evolve-center/AutoEvolveCenterPage'
import { AutoEvolveEntryBar } from '../auto-evolve-center/AutoEvolveEntryBar'
import type {
  AutoEvolveCenterTab,
  AutoEvolveCenterView
} from '../auto-evolve-center/auto-evolve-center-tabs'
import type { RequestedDecisionTarget } from '../auto-evolve-center/DecisionStream'
import { returnToAutoEvolveOrigin } from '../auto-evolve-center/auto-evolve-navigation'
import { useAutoEvolveCenter } from '../auto-evolve-center/use-auto-evolve-center'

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
  // The Auto Evolve center is host-level: its entry must not depend on which
  // task provider is selected or available (issue #281).
  const autoEvolve = useAutoEvolveCenter()
  const [autoEvolveTab, setAutoEvolveTab] = useState<AutoEvolveCenterTab>('tasks')
  // The single Auto Evolve entry lands on its overview; the run strip can
  // deep-link into a stream, and re-entering the tab returns to the overview.
  const [evolveView, setEvolveView] = useState<AutoEvolveCenterView>('overview')
  // AE-14: the sidebar Target icon carries a one-shot repo id on taskPageData;
  // each openTaskPage call is a new object, so identity — not the string —
  // decides whether the request was already consumed. Render-phase adjustment
  // is the sanctioned alternative to an effect for prop-change requests.
  const [goalsFocusRepoId, setGoalsFocusRepoId] = useState<string | undefined>()
  const [consumedGoalsPageData, setConsumedGoalsPageData] = useState<unknown>(null)
  const [consumedViewPageData, setConsumedViewPageData] = useState<unknown>(null)
  const [consumedNavigationPageData, setConsumedNavigationPageData] = useState<unknown>(null)
  const [requestedDecision, setRequestedDecision] = useState<RequestedDecisionTarget | null>(null)
  const [activityStop, setActivityStop] = useState<
    AutoEvolveTaskPageNavigation['activityStop'] | null
  >(null)
  const [returnLocation, setReturnLocation] = useState<AutoEvolveReturnLocation | null>(null)
  const [navigationRefreshNonce, setNavigationRefreshNonce] = useState(0)
  const goalsRepoRequest = model.pageData?.autoEvolveGoalsRepoId
  const viewRequest = model.pageData?.autoEvolveView
  const autoEvolveNavigation = model.pageData?.autoEvolveNavigation
  const onAutoEvolveTabChange = (tab: AutoEvolveCenterTab, view?: AutoEvolveCenterView): void => {
    setAutoEvolveTab(tab)
    setEvolveView(view ?? 'overview')
  }
  if (
    goalsRepoRequest &&
    autoEvolve.available &&
    model.pageData !== consumedGoalsPageData
  ) {
    setConsumedGoalsPageData(model.pageData)
    setAutoEvolveTab('evolve')
    setEvolveView('goals')
    setGoalsFocusRepoId(goalsRepoRequest)
    setActivityStop(null)
  }
  if (
    viewRequest &&
    autoEvolve.available &&
    model.pageData !== consumedViewPageData
  ) {
    setConsumedViewPageData(model.pageData)
    setAutoEvolveTab('evolve')
    setEvolveView(viewRequest)
    setActivityStop(null)
  }
  if (
    autoEvolveNavigation &&
    autoEvolve.available &&
    model.pageData !== consumedNavigationPageData
  ) {
    const nextNonce = navigationRefreshNonce + 1
    setConsumedNavigationPageData(model.pageData)
    setAutoEvolveTab('evolve')
    setEvolveView(autoEvolveNavigation.view)
    setActivityStop(autoEvolveNavigation.activityStop ?? null)
    setReturnLocation(autoEvolveNavigation.returnLocation ?? null)
    setNavigationRefreshNonce(nextNonce)
    setRequestedDecision(
      autoEvolveNavigation.decisionKey
        ? {
            key: autoEvolveNavigation.decisionKey,
            signature: autoEvolveNavigation.decisionSignature,
            question: autoEvolveNavigation.decisionQuestion,
            openEvidence: autoEvolveNavigation.openEvidence,
            refreshing: true,
            nonce: nextNonce
          }
        : null
    )
  }
  const refreshAutoEvolve = autoEvolve.refresh
  useEffect(() => {
    if (navigationRefreshNonce === 0) {
      return
    }
    let cancelled = false
    const finish = (ok: boolean): void => {
      if (cancelled) {
        return
      }
      setRequestedDecision((current) =>
        current && current.nonce === navigationRefreshNonce
          ? { ...current, refreshing: false, refreshFailed: !ok }
          : current
      )
    }
    void refreshAutoEvolve().then(finish, () => finish(false))
    return () => {
      cancelled = true
    }
  }, [refreshAutoEvolve, navigationRefreshNonce])
  useEffect(() => {
    if (!autoEvolve.available && autoEvolveTab !== 'tasks') {
      setAutoEvolveTab('tasks')
    }
  }, [autoEvolve.available, autoEvolveTab])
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
        <AutoEvolveEntryBar
          model={autoEvolve}
          tab={autoEvolveTab}
          onTabChange={onAutoEvolveTabChange}
        />
        {autoEvolveTab === 'evolve' ? (
          <AutoEvolveCenterPage
            model={autoEvolve}
            view={evolveView}
            onViewChange={(view, goalsRepoId) => {
              setEvolveView(view)
              if (goalsRepoId) {
                setGoalsFocusRepoId(goalsRepoId)
              }
            }}
            goalsFocusRepoId={goalsFocusRepoId}
            activityStop={activityStop}
            requestedDecision={requestedDecision}
            onDismissRequestedDecision={() => setRequestedDecision(null)}
            returnLocation={returnLocation}
            onReturnToOrigin={
              returnLocation ? () => returnToAutoEvolveOrigin(returnLocation) : undefined
            }
          />
        ) : (
          <>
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
          </>
        )}
      </div>
    </div>
  )
}
