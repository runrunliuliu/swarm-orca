import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { fetchMentoredPairTurnCount } from '@/lib/mentor-pair-activity'
import {
  degradeMentoredPairToSingleAgent,
  releaseMentoredMentor,
  retryMentoredMentor
} from '@/lib/mentor-pair-lifecycle'
import { useMentoredPair } from '@/lib/mentor-pair-state'

/** Gentle nudge past this many mailbox records; the design doc's "8 turns". */
const MENTOR_TURN_REMINDER_THRESHOLD = 8
const TURN_POLL_INTERVAL_MS = 5_000

type BarAction = 'release' | 'retry' | 'degrade'

/**
 * The Mentored collaboration bar (issue #389, M2): a lightweight strip above
 * the workspace panes, visible only while the active worktree holds a live
 * pair record. It answers the three things a reader needs at a glance — is
 * the pair up, how chatty is the mailbox, and how do I get rid of the Mentor
 * — and it is the only surface that offers retry/degrade after a partial
 * startup failure, so the Worker and its worktree are never rolled back.
 *
 * Turn count comes from `orchestration.check --all` on the Run mailbox (see
 * mentor-pair-activity); a failed poll hides the number, never fakes one.
 */
export function MentoredPairBar({
  worktreeId
}: {
  worktreeId: string | null
}): React.JSX.Element | null {
  const pair = useMentoredPair(worktreeId)
  const [collapsed, setCollapsed] = useState(false)
  const [turns, setTurns] = useState<number | null>(null)
  const [busy, setBusy] = useState<BarAction | null>(null)
  const [actionFailed, setActionFailed] = useState(false)

  const runId = pair?.runId ?? null
  const workerHandle = pair?.workerHandle ?? null
  const status = pair?.status ?? null

  useEffect(() => {
    setTurns(null)
    setActionFailed(false)
    if (!worktreeId || !pair || (status !== 'active' && status !== 'launching')) {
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

  const runAction = useCallback(
    async (action: BarAction) => {
      if (!worktreeId || busy !== null) {
        return
      }
      setBusy(action)
      setActionFailed(false)
      try {
        const outcome =
          action === 'release'
            ? await releaseMentoredMentor(worktreeId)
            : action === 'retry'
              ? (await retryMentoredMentor(worktreeId), { ok: true as const })
              : await degradeMentoredPairToSingleAgent(worktreeId)
        if (!outcome.ok) {
          setActionFailed(true)
        }
      } catch (error) {
        console.warn('Mentored bar: action failed', error)
        setActionFailed(true)
      } finally {
        setBusy(null)
      }
    },
    [worktreeId, busy]
  )

  if (!worktreeId || !pair) {
    return null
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
  )
}
