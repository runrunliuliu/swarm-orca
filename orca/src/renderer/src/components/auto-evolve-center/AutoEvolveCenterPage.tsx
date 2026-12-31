import { useMemo, useState } from 'react'
import { ArrowLeft, Settings2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { AutoEvolveReturnLocation } from '@/store/slices/ui/ui-slice-contract-core'
import type { AutoEvolveCenterSnapshot } from '../../../../shared/auto-evolve-center-types'
import {
  AUTO_EVOLVE_CENTER_SETTINGS_VIEWS,
  type AutoEvolveCenterView
} from './auto-evolve-center-tabs'
import { partitionCenterItems } from './auto-evolve-center-model'
import { centerNavState } from './auto-evolve-center-nav'
import { DecisionStream, type RequestedDecisionTarget } from './DecisionStream'
import { DeliveryStream, ReviewStream } from './ItemStreams'
import { NotificationStream } from './NotificationStream'
import { CenterRail } from './CenterRail'
import { CenterMetricsBand } from './CenterMetricsBand'
import { CenterOverview } from './CenterOverview'
import { GoalsView } from './GoalsView'
import { useGoalsProposalHandoff } from './use-goals-proposal-handoff'
import { DeliverySettingsView } from './DeliverySettingsView'
import { AutoEvolveRunStrip } from './AutoEvolveRunStrip'
import { DiscoveryConfigPage } from './DiscoveryConfigPage'
import { TickActivityView } from './TickActivityView'
import { MergeTrainView } from './MergeTrainView'
import { autoEvolveProjectKey } from './auto-evolve-project-filter'
import { useAutoEvolveProjectSelection } from './use-auto-evolve-project-selection'
import { useAutoEvolveLiveConfig } from './use-auto-evolve-live-config'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import './auto-evolve-center.css'

// #718: the tab bar is AUTO_EVOLVE_CENTER_NAV_VIEWS (overview → goals →
// decisions → reviews → [#717 train slot] → notifications → activity); the
// delivery and discovery configuration views moved into the settings menu.

function viewLabel(view: AutoEvolveCenterView): string {
  switch (view) {
    case 'overview':
      return translate('auto.components.auto-evolve-center.view.overview', 'Overview')
    case 'goals':
      return translate('auto.components.auto-evolve-center.view.goals', 'Goals')
    case 'delivery':
      return translate('auto.components.auto-evolve-center.view.delivery', 'Delivery')
    case 'decisions':
      return translate('auto.components.auto-evolve-center.stream.decisions', 'Decisions')
    case 'reviews':
      return translate('auto.components.auto-evolve-center.stream.reviews', 'Reviews')
    case 'train':
      return translate('auto.components.auto-evolve-center.view.train', 'Merge Train')
    case 'notifications':
      return translate('auto.components.auto-evolve-center.stream.notifications', 'Notifications')
    case 'activity':
      return translate('auto.components.auto-evolve-center.view.activity', 'Tick activity')
    case 'discovery':
      return translate(
        'auto.components.auto-evolve-center.view.discovery',
        'Discovery & filing'
      )
  }
}

/**
 * Auto Evolve center (design §8.1 fig.2/3/4): an Overview landing view plus
 * Decisions / Reviews / Notifications streams over the live snapshot, with the
 * guardrail + policy rail. `view`/`onViewChange` are controlled so the
 * sidebar can deep-link straight into a stream.
 */
export function AutoEvolveCenterPage({
  model,
  view,
  onViewChange,
  goalsFocusRepoId,
  activityStop = null,
  requestedDecision = null,
  onDismissRequestedDecision,
  returnLocation = null,
  onReturnToOrigin
}: {
  model: AutoEvolveCenterModel
  view: AutoEvolveCenterView
  onViewChange: (view: AutoEvolveCenterView, goalsRepoId?: string) => void
  /** Repo id to preselect when opening Goals. */
  goalsFocusRepoId?: string
  /** Activity focus target for a resumable pool stop (#712). */
  activityStop?: { repo: string; poolId?: string } | null
  requestedDecision?: RequestedDecisionTarget | null
  onDismissRequestedDecision?: () => void
  returnLocation?: AutoEvolveReturnLocation | null
  onReturnToOrigin?: () => void
}): React.JSX.Element {
  const { status, snapshot, error } = model

  if (status === 'unconfigured') {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.unconfigured',
          'Auto Evolve is not configured on this host.'
        )}
      </div>
    )
  }
  if (!snapshot) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
        <span>
          {status === 'error'
            ? (error ?? translate('auto.components.auto-evolve-center.loadError', 'Failed to load.'))
            : translate('auto.components.auto-evolve-center.loading', 'Loading Auto Evolve…')}
        </span>
        {status === 'error' ? (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => void model.refresh()}
          >
            {translate('auto.components.auto-evolve-center.retry', 'Retry')}
          </Button>
        ) : null}
      </div>
    )
  }
  return (
    <CenterBody
      model={model}
      snapshot={snapshot}
      view={view}
      onViewChange={onViewChange}
      goalsFocusRepoId={goalsFocusRepoId}
      activityStop={activityStop}
      requestedDecision={requestedDecision}
      onDismissRequestedDecision={onDismissRequestedDecision}
      returnLocation={returnLocation}
      onReturnToOrigin={onReturnToOrigin}
    />
  )
}

function CenterBody({
  model,
  snapshot,
  view,
  onViewChange,
  goalsFocusRepoId,
  activityStop,
  requestedDecision,
  onDismissRequestedDecision,
  returnLocation,
  onReturnToOrigin
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
  view: AutoEvolveCenterView
  onViewChange: (view: AutoEvolveCenterView, goalsRepoId?: string) => void
  goalsFocusRepoId?: string
  activityStop?: { repo: string; poolId?: string } | null
  requestedDecision?: RequestedDecisionTarget | null
  onDismissRequestedDecision?: () => void
  returnLocation?: AutoEvolveReturnLocation | null
  onReturnToOrigin?: () => void
}): React.JSX.Element {
  const {
    projects,
    selectedProject,
    setSelectedProjectKey,
    filteredSnapshot,
    attention,
    showProjectBadges
  } = useAutoEvolveProjectSelection({
    snapshot,
    now: model.now,
    baseAttention: model.attention,
    goalsFocusRepoId,
    activityStopRepo: activityStop?.repo,
    requestedDecision
  })
  const centerModel = useMemo<AutoEvolveCenterModel>(
    () => ({ ...model, snapshot: filteredSnapshot, attention }),
    [attention, filteredSnapshot, model]
  )
  const streams = partitionCenterItems(filteredSnapshot)
  const discoveryModel = useAutoEvolveLiveConfig(view === 'discovery')
  const [trainKey, setTrainKey] = useState<string | null>(null)
  const {
    counts,
    goalProposalCount,
    notificationAttentionCount,
    trainCount,
    navViews
  } = centerNavState({
    snapshot: filteredSnapshot,
    attention,
    notifications: streams.notifications,
    trainKey
  })

  const handleViewChange = (nextView: AutoEvolveCenterView, goalsRepoId?: string): void => {
    if (goalsRepoId) {
      setSelectedProjectKey(autoEvolveProjectKey(goalsRepoId))
    }
    onViewChange(nextView, goalsRepoId)
  }

  // Issue #770 (design-19/20): "tweak in Goals editor" jumps to the Goals view
  // with the proposal's draftGoals loaded; saving decides the proposal with
  // editedGoals under the same baseVersion lock.
  const { goalsProposalDraft, consumeGoalsProposalDraft, openProposalInGoals } =
    useGoalsProposalHandoff({
      snapshot: filteredSnapshot,
      openGoals: (repo) => handleViewChange('goals', repo)
    })
  return (
    <div
      className="ae-scope flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden"
      data-testid="auto-evolve-center"
    >
      {returnLocation && onReturnToOrigin ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="auto-evolve-return-origin"
            onClick={onReturnToOrigin}
          >
            <ArrowLeft className="size-3.5" />
            {returnLocation.label
              ? translate('auto.components.auto-evolve-center.nav.returnNamed', 'Back to {{label}}', {
                  label: returnLocation.label
                })
              : translate(
                  'auto.components.auto-evolve-center.nav.returnTerminal',
                  'Back to previous view'
                )}
          </Button>
        </div>
      ) : null}
      <AutoEvolveRunStrip
        model={centerModel}
        minimal
        suppressRenewalBanners={view === 'overview'}
        projects={projects}
        selectedProject={selectedProject}
        onSelectProject={setSelectedProjectKey}
        showProjectSwitcher={projects.length > 1}
      />
      <nav
        className="ae-hairline-b flex flex-wrap items-center gap-1"
        aria-label={translate('auto.components.auto-evolve-center.runStrip.title', 'Auto Evolve')}
      >
        {navViews.map((id) => {
          const count =
            id === 'decisions' || id === 'reviews' || id === 'notifications'
              ? counts[id]
              : id === 'goals'
                ? goalProposalCount
                : id === 'train'
                  ? trainCount
                  : null
          const selected = view === id
          return (
            <button
              key={id}
              type="button"
              aria-pressed={selected}
              onClick={() => handleViewChange(id)}
              className={cn(
                '-mb-px inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 text-xs transition-colors',
                selected
                  ? 'border-status-success font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              {viewLabel(id)}
              {count !== null && count > 0 ? (
                <span
                  className={cn(
                    'ae-pill ae-pill--xs',
                    id === 'reviews'
                      ? 'ae-pill--info'
                      : id === 'goals'
                        ? 'ae-pill--info'
                        : id === 'decisions' || id === 'train'
                          ? 'ae-pill--warning'
                          : id === 'notifications' && notificationAttentionCount > 0
                            ? 'ae-pill--danger'
                            : 'ae-pill--neutral'
                  )}
                >
                  {count}
                </span>
              ) : null}
            </button>
          )
        })}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-pressed={AUTO_EVOLVE_CENTER_SETTINGS_VIEWS.includes(view)}
              className={cn(
                'ml-auto -mb-px inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 text-xs transition-colors',
                AUTO_EVOLVE_CENTER_SETTINGS_VIEWS.includes(view)
                  ? 'border-status-success font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              <Settings2 className="size-3.5" aria-hidden />
              {translate('auto.components.auto-evolve-center.view.settings', 'Settings')}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {AUTO_EVOLVE_CENTER_SETTINGS_VIEWS.map((id) => (
              <DropdownMenuItem key={id} onSelect={() => handleViewChange(id)}>
                {viewLabel(id)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>
      {view === 'discovery' ? (
        <DiscoveryConfigPage model={discoveryModel} />
      ) : view === 'train' ? (
        <div className="scrollbar-sleek min-h-0 min-w-0 flex-1 overflow-y-auto">
          <MergeTrainView
            snapshot={filteredSnapshot}
            onRefresh={() => void model.refresh()}
            onOperation={
              model.mergeTrain
                ? (op, payload) => void model.mergeTrain?.(op, payload)
                : undefined
            }
            selectedKey={trainKey}
            onSelect={setTrainKey}
          />
        </div>
      ) : (
      <>
      {view === 'overview' ? (
        <CenterMetricsBand model={centerModel} snapshot={filteredSnapshot} />
      ) : null}
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_280px] lg:overflow-hidden">
        <div className="scrollbar-sleek shrink-0 pr-1 lg:min-h-0 lg:overflow-y-auto">
          {view === 'overview' ? (
            <CenterOverview
              model={centerModel}
              snapshot={filteredSnapshot}
              detailSnapshot={snapshot}
              onOpenView={handleViewChange}
              showProjectBadges={showProjectBadges}
            />
          ) : view === 'goals' ? (
            <GoalsView
              model={centerModel}
              snapshot={filteredSnapshot}
              focusRepoId={goalsFocusRepoId ?? selectedProject?.repo}
              proposalDraft={goalsProposalDraft}
              onConsumeProposalDraft={consumeGoalsProposalDraft}
              onOpenDecisions={() => handleViewChange('decisions')}
            />
          ) : view === 'delivery' ? (
            <DeliverySettingsView model={centerModel} snapshot={filteredSnapshot} />
          ) : view === 'decisions' ? (
            <DecisionStream
              model={centerModel}
              snapshot={filteredSnapshot}
              detailSnapshot={snapshot}
              showProjectBadges={showProjectBadges}
              requestedDecision={requestedDecision}
              onDismissRequestedDecision={onDismissRequestedDecision}
              onOpenProposalInGoals={openProposalInGoals}
            />
          ) : view === 'reviews' ? (
            <div className="flex flex-col gap-4">
              <ReviewStream
                model={centerModel}
                items={streams.reviews}
                showProjectBadges={showProjectBadges}
              />
              <DeliveryStream
                model={centerModel}
                items={streams.deliveries}
                showProjectBadges={showProjectBadges}
              />
            </div>
          ) : view === 'activity' ? (
            <TickActivityView
              model={centerModel}
              snapshot={filteredSnapshot}
              focusStop={activityStop}
              onOpenPlan={() => handleViewChange('goals', activityStop?.repo)}
            />
          ) : (
            <NotificationStream model={centerModel} items={streams.notifications} />
          )}
        </div>
        <div className="scrollbar-sleek shrink-0 lg:min-h-0 lg:overflow-y-auto">
          <CenterRail model={centerModel} snapshot={filteredSnapshot} view={view} />
        </div>
      </div>
      </>
      )}
    </div>
  )
}
