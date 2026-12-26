import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { translate } from '@/i18n/i18n'
import { fetchMentoredPairTurnCount } from '@/lib/mentor-pair-activity'
import {
  degradeMentoredPairToSingleAgent,
  releaseMentoredMentor,
  retryMentoredMentor
} from '@/lib/mentor-pair-lifecycle'
import { reenableMentoredMentor } from '@/lib/mentor-pair-reenable'
import { dismissReleasedMentoredPairBar, useMentoredPair } from '@/lib/mentor-pair-state'
import type { MentoredLaunchLayout } from '@/lib/swarm-launch-prompt'
import { MentorPairHistoryDrawer } from './mentor-pair-history-drawer'

/** Gentle nudge past this many mailbox records; the design doc's "8 turns". */
const MENTOR_TURN_REMINDER_THRESHOLD = 8
const TURN_POLL_INTERVAL_MS = 5_000

type BarAction = 'release' | 'retry' | 'degrade' | 'reenable'

/**
 * The Mentored collaboration bar (issue #389, #552): a lightweight strip above
 * the workspace panes. Active pairs show live status, turn count, history and
 * release controls; released pairs fold into a slim single line with history
 * inspection, re-enable and dismiss controls.
 */
export function MentoredPairBar({
  worktreeId
}: {
  worktreeId: string | null
}): React.JSX.Element | null {
  // The action guard outlives the keyed content so switching worktrees cannot
  // reset it while an async action is still running for the previous worktree.
  const [busyAction, setBusyAction] = useState<{
    worktreeId: string
    action: BarAction
  } | null>(null)
  const setBusy = useCallback(
    (action: BarAction | null) => {
      setBusyAction((current) => {
        if (action !== null) {
          return worktreeId ? { worktreeId, action } : current
        }
        return current && worktreeId && current.worktreeId === worktreeId ? null : current
      })
    },
    [worktreeId]
  )
  if (!worktreeId) {
    return null
  }
  return (
    <MentoredPairBarContent
      key={worktreeId}
      worktreeId={worktreeId}
      busy={busyAction?.worktreeId === worktreeId ? busyAction.action : null}
      onBusyChange={setBusy}
    />
  )
}

function MentoredPairBarContent({
  worktreeId,
  busy,
  onBusyChange
}: {
  worktreeId: string
  busy: BarAction | null
  onBusyChange: (action: BarAction | null) => void
}): React.JSX.Element | null {
  const pair = useMentoredPair(worktreeId)
  const [collapsed, setCollapsed] = useState(false)
  const [turns, setTurns] = useState<number | null>(null)
  const [actionFailed, setActionFailed] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [reenableOpen, setReenableOpen] = useState(false)
  const [reenableLayout, setReenableLayout] = useState<MentoredLaunchLayout>(
    () => pair?.layout ?? 'split'
  )
  const [reenableModel, setReenableModel] = useState(() => pair?.mentorModel ?? '')

  const runId = pair?.runId ?? null
  const workerHandle = pair?.workerHandle ?? null
  const status = pair?.status ?? null

  useEffect(() => {
    setActionFailed(null)
    if (!pair) {
      setTurns(null)
      return
    }
    if (status === 'released') {
      setTurns(pair.lastTurnCount ?? null)
      if (!runId || pair.lastTurnCount != null) {
        return
      }
      let cancelled = false
      void fetchMentoredPairTurnCount(worktreeId, pair).then((count) => {
        if (!cancelled && count !== null) {
          setTurns(count)
        }
      })
      return () => {
        cancelled = true
      }
    }
    setTurns(null)
    if (status !== 'active' && status !== 'launching') {
      return
    }
    if (!runId || !workerHandle) {
      return
    }
    let cancelled = false
    const poll = (): void => {
      void fetchMentoredPairTurnCount(worktreeId, pair).then((count) => {
        if (!cancelled) {
          setTurns(count)
        }
      })
    }
    poll()
    const timer = setInterval(poll, TURN_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [worktreeId, pair, status, runId, workerHandle])

  const pairLayout = pair?.layout
  const pairMentorModel = pair?.mentorModel
  useEffect(() => {
    if (pairLayout) {
      setReenableLayout(pairLayout)
      setReenableModel(pairMentorModel ?? '')
    }
  }, [pairLayout, pairMentorModel])

  const runAction = useCallback(
    async (action: BarAction) => {
      if (busy !== null) {
        return
      }
      onBusyChange(action)
      setActionFailed(null)
      try {
        const outcome =
          action === 'release'
            ? await releaseMentoredMentor(worktreeId)
            : action === 'retry'
              ? (await retryMentoredMentor(worktreeId), { ok: true as const })
              : action === 'reenable'
                ? await reenableMentoredMentor(worktreeId, {
                    layout: reenableLayout,
                    mentorModel: reenableModel.trim() || null
                  })
                : await degradeMentoredPairToSingleAgent(worktreeId)
        if (!outcome.ok) {
          setActionFailed('reason' in outcome ? outcome.reason : 'failed')
        } else if (action === 'reenable') {
          setReenableOpen(false)
        }
      } catch (error) {
        console.warn('Mentored bar: action failed', error)
        setActionFailed('failed')
      } finally {
        onBusyChange(null)
      }
    },
    [worktreeId, busy, onBusyChange, reenableLayout, reenableModel]
  )

  if (!pair || pair.barDismissed) {
    return null
  }

  if (status === 'released') {
    const displayedTurns = turns ?? pair.lastTurnCount ?? null
    return (
      <>
        <div
          className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-0.5 text-xs text-muted-foreground"
          data-mentored-pair-bar="released"
        >
          <span className="font-medium text-foreground">
            {translate('auto.components.MentoredPairBar.title', 'Mentored')}
          </span>
          <span>·</span>
          <span>{translate('auto.components.MentoredPairBar.statusReleased', 'Released')}</span>
          {displayedTurns !== null ? (
            <>
              <span>·</span>
              <span>
                {translate('auto.components.MentoredPairBar.turns', 'Turns: {{value0}}', {
                  value0: displayedTurns
                })}
              </span>
            </>
          ) : null}
          {actionFailed ? (
            <span className="text-destructive">
              {actionFailed === 'worker-missing'
                ? translate(
                    'auto.components.MentoredPairBar.reenableFailed',
                    'Could not re-enable Mentor; check that the Worker terminal is still running.'
                  )
                : actionFailed === 'run-create'
                  ? translate(
                      'auto.components.MentoredPairBar.reenableFailedRunCreate',
                      'Could not re-enable Mentor; failed to create a new collaboration Run.'
                    )
                  : translate(
                      'auto.components.MentoredPairBar.reenableFailedGeneric',
                      'Could not re-enable Mentor; try again.'
                    )}
            </span>
          ) : null}
          <span className="flex-1" />
          {pair.runId ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setHistoryOpen(true)}
            >
              {translate('auto.components.MentoredPairBar.viewHistory', 'View history')}
            </Button>
          ) : null}
          <Popover open={reenableOpen} onOpenChange={setReenableOpen}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" size="xs" disabled={busy !== null}>
                {translate('auto.components.MentoredPairBar.reenable', 'Re-enable Mentor')}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-64">
              <div className="space-y-2.5 p-3 text-xs">
                <div className="font-medium text-foreground">
                  {translate(
                    'auto.components.MentoredPairBar.reenableHeading',
                    'Re-enable Mentor ({{value0}})',
                    { value0: pair.mentorAgent }
                  )}
                </div>
                <div className="space-y-1">
                  <div className="text-muted-foreground">
                    {translate('auto.components.MentoredPairBar.reenableLayout', 'Layout')}
                  </div>
                  <div className="flex gap-1">
                    <Button
                      type="button"
                      variant={reenableLayout === 'split' ? 'secondary' : 'outline'}
                      size="xs"
                      onClick={() => setReenableLayout('split')}
                    >
                      {translate(
                        'auto.components.new.workspace.launch.mentored.layoutSplit',
                        'Side by side'
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant={reenableLayout === 'tabs' ? 'secondary' : 'outline'}
                      size="xs"
                      onClick={() => setReenableLayout('tabs')}
                    >
                      {translate(
                        'auto.components.new.workspace.launch.mentored.layoutTabs',
                        'Two tabs'
                      )}
                    </Button>
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="text-muted-foreground">
                    {translate(
                      'auto.components.MentoredPairBar.reenableModel',
                      'Model override (optional)'
                    )}
                  </div>
                  <Input
                    value={reenableModel}
                    onChange={(event) => setReenableModel(event.target.value)}
                    placeholder={translate(
                      'auto.components.MentoredPairBar.reenableModelPlaceholder',
                      'Agent default'
                    )}
                  />
                </div>
                <div className="flex justify-end gap-1.5 pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setReenableOpen(false)}
                  >
                    {translate('auto.components.MentoredPairBar.cancel', 'Cancel')}
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    size="xs"
                    disabled={busy !== null}
                    onClick={() => void runAction('reenable')}
                  >
                    {translate('auto.components.MentoredPairBar.reenableConfirm', 'Start Mentor')}
                  </Button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={translate(
              'auto.components.MentoredPairBar.dismissReleased',
              'Dismiss released Mentor bar'
            )}
            onClick={() => dismissReleasedMentoredPairBar(worktreeId)}
          >
            <X />
          </Button>
        </div>
        <MentorPairHistoryDrawer
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          worktreeId={worktreeId}
          pair={pair}
        />
      </>
    )
  }

  const statusKey =
    status === 'launching'
      ? 'auto.components.MentoredPairBar.statusLaunching'
      : status === 'mentor-failed'
        ? 'auto.components.MentoredPairBar.statusFailed'
        : 'auto.components.MentoredPairBar.statusActive'
  const statusFallback =
    status === 'launching'
      ? 'Mentor starting…'
      : status === 'mentor-failed'
        ? 'Mentor failed to start'
        : 'Mentor active'

  return (
    <>
      <div
        className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1 text-xs text-muted-foreground"
        data-mentored-pair-bar={pair.status}
      >
        <span className="font-medium text-foreground">
          {translate('auto.components.MentoredPairBar.title', 'Mentored')}
        </span>
        {collapsed ? null : (
          <>
            <span>{translate(statusKey, statusFallback)}</span>
            {turns !== null ? (
              <span>
                {translate('auto.components.MentoredPairBar.turns', 'Turns: {{value0}}', {
                  value0: turns
                })}
              </span>
            ) : null}
            {turns !== null && turns > MENTOR_TURN_REMINDER_THRESHOLD ? (
              <span className="text-status-warning">
                {translate(
                  'auto.components.MentoredPairBar.turnsReminder',
                  'Many mentor exchanges ({{value0}}); consider releasing the Mentor or wrapping up.',
                  { value0: turns }
                )}
              </span>
            ) : null}
            {actionFailed ? (
              <span className="text-destructive">
                {translate(
                  'auto.components.MentoredPairBar.actionFailed',
                  'The Mentor action did not finish; the pair is still recorded — try again.'
                )}
              </span>
            ) : null}
            <span className="flex-1" />
            {pair.runId ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setHistoryOpen(true)}
              >
                {translate('auto.components.MentoredPairBar.viewHistory', 'View history')}
              </Button>
            ) : null}
            {status === 'mentor-failed' ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy !== null}
                  onClick={() => void runAction('retry')}
                >
                  {translate('auto.components.MentoredPairBar.retry', 'Retry Mentor')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy !== null}
                  onClick={() => void runAction('degrade')}
                >
                  {translate(
                    'auto.components.MentoredPairBar.degrade',
                    'Continue as single agent'
                  )}
                </Button>
              </>
            ) : status === 'active' ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy !== null}
                onClick={() => void runAction('release')}
              >
                {translate('auto.components.MentoredPairBar.release', 'Release Mentor')}
              </Button>
            ) : null}
          </>
        )}
        <span className={collapsed ? 'flex-1' : undefined} />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={translate(
            collapsed
              ? 'auto.components.MentoredPairBar.expand'
              : 'auto.components.MentoredPairBar.collapse',
            collapsed ? 'Show collaboration bar' : 'Hide collaboration bar'
          )}
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? <ChevronDown /> : <ChevronUp />}
        </Button>
      </div>
      <MentorPairHistoryDrawer
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        worktreeId={worktreeId}
        pair={pair}
      />
    </>
  )
}
