import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, BellOff, Clock, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import type {
  AutoEvolveAttentionAlert,
  AutoEvolveAttentionState,
  AutoEvolveAttentionTarget
} from '../../../../shared/auto-evolve-center-types'
import { formatCenterRemaining } from './auto-evolve-center-model'
import { requestAutoEvolveCenterWithDiagnostics } from './auto-evolve-center-diagnostics'
import './auto-evolve-center.css'

const SNOOZE_15M_MS = 15 * 60_000
const SNOOZE_1H_MS = 60 * 60_000
const BACKGROUND_POLL_MS = 30_000
const MAX_VISIBLE_ALERTS = 3

/**
 * Global floating attention overlay for Auto Evolve (#395).
 * Consumes the main-process deduplicated attention state so multiple windows
 * never fire duplicate alerts. Local snooze only adjusts reminder timing and
 * never alters backend authorization or request deadlines.
 */
export function AutoEvolveAttentionOverlay(): React.JSX.Element | null {
  const openTaskPage = useAppStore((s) => s.openTaskPage)
  const [attention, setAttention] = useState<AutoEvolveAttentionState | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const navigateToTarget = useCallback(
    (target: AutoEvolveAttentionTarget) => {
      openTaskPage({
        autoEvolveView: target.view,
        ...(target.view === 'overview' || target.view === 'decisions' || target.view === 'reviews'
          ? {}
          : {})
      })
    },
    [openTaskPage]
  )

  useEffect(() => {
    const api = window.api?.autoEvolveCenter
    if (!api) {
      return
    }
    let active = true
    let configured = true

    if (api.getAttentionState) {
      void api.getAttentionState().then((state) => {
        if (active && state) {
          setAttention(state)
        }
      })
    }

    const unsubState = api.onAttentionUpdated?.((state) => {
      if (active) {
        setAttention(state)
      }
    })
    const unsubNavigate = api.onNavigate?.((target) => {
      if (active) {
        navigateToTarget(target)
      }
    })

    // Keep main-process attention state fresh even while the user stays in a
    // terminal workspace away from the Tasks page; stops immediately if unconfigured.
    const pollSnapshot = async (): Promise<void> => {
      if (!configured || document.visibilityState === 'hidden') {
        return
      }
      try {
        const result = await requestAutoEvolveCenterWithDiagnostics(
          { action: 'snapshot' },
          'feed-poll'
        )
        if (result !== null && result.status === 'unconfigured') {
          configured = false
        }
      } catch {
        // Ignore transient poll errors; next interval or manual refresh retries.
      }
    }

    void pollSnapshot()
    const pollTimer = window.setInterval(() => void pollSnapshot(), BACKGROUND_POLL_MS)
    const clockTimer = window.setInterval(() => setNow(Date.now()), 30_000)

    return () => {
      active = false
      unsubState?.()
      unsubNavigate?.()
      window.clearInterval(pollTimer)
      window.clearInterval(clockTimer)
    }
  }, [navigateToTarget])

  if (!attention || attention.alerts.length === 0) {
    return null
  }

  const visible = attention.alerts.slice(0, MAX_VISIBLE_ALERTS)
  const overflow = attention.alerts.length - visible.length

  const handleSnooze = (alert: AutoEvolveAttentionAlert, delayMs: number): void => {
    const api = window.api?.autoEvolveCenter
    if (!api?.snoozeAttention) {
      return
    }
    void api.snoozeAttention(alert.key, delayMs).then((next) => {
      if (next) {
        setAttention(next)
      }
    })
  }

  const handleDismiss = (alert: AutoEvolveAttentionAlert): void => {
    const api = window.api?.autoEvolveCenter
    if (!api?.dismissAttention) {
      return
    }
    void api.dismissAttention(alert.key).then((next) => {
      if (next) {
        setAttention(next)
      }
    })
  }

  return (
    <div
      className="ae-scope flex flex-col gap-2"
      data-testid="auto-evolve-attention-overlay"
      role="region"
      aria-label={translate(
        'auto.components.auto-evolve-center.attention.region',
        'Auto Evolve alerts'
      )}
    >
      {visible.map((alert) => {
        const remainingMs = alert.deadlineAt != null ? Math.max(0, alert.deadlineAt - now) : null
        return (
          <div
            key={alert.key}
            data-testid={`attention-card-${alert.kind}`}
            className="ae-card flex flex-col gap-2 border border-border bg-card p-3 shadow-md"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <AlertTriangle className="size-3.5 shrink-0 text-status-warning" aria-hidden />
                <span className="truncate text-xs font-semibold text-foreground">
                  {alert.title}
                </span>
                {alert.count && alert.count > 1 ? (
                  <span className="ae-pill ae-pill--xs ae-pill--info">{alert.count}</span>
                ) : null}
              </div>
              <button
                type="button"
                aria-label={translate(
                  'auto.components.auto-evolve-center.attention.dismiss',
                  'Dismiss alert'
                )}
                onClick={() => handleDismiss(alert)}
                className="rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>

            <p className="text-[11.5px] text-muted-foreground">{alert.summary}</p>

            {remainingMs !== null ? (
              <div className="flex items-center gap-1 text-[10.5px] tabular-nums text-muted-foreground">
                <Clock className="size-3" aria-hidden />
                <span>
                  {translate(
                    'auto.components.auto-evolve-center.attention.deadlineRemaining',
                    'Deadline in {{time}} (snooze does not extend deadline)',
                    { time: formatCenterRemaining(remainingMs) }
                  )}
                </span>
              </div>
            ) : null}

            {attention.permissionBlocked ? (
              <div className="flex items-center gap-1 text-[10.5px] text-muted-foreground">
                <BellOff className="size-3 shrink-0" aria-hidden />
                <span>
                  {translate(
                    'auto.components.auto-evolve-center.attention.permissionBlocked',
                    'System notifications are off; in-app alerts and sidebar remain active.'
                  )}
                </span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <Button size="xs" onClick={() => navigateToTarget(alert.target)}>
                {translate('auto.components.auto-evolve-center.attention.inspect', 'Inspect')}
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => handleSnooze(alert, SNOOZE_15M_MS)}
              >
                {translate('auto.components.auto-evolve-center.attention.snooze15m', 'Snooze 15m')}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => handleSnooze(alert, SNOOZE_1H_MS)}>
                {translate('auto.components.auto-evolve-center.attention.snooze1h', '1h')}
              </Button>
            </div>
          </div>
        )
      })}
      {overflow > 0 ? (
        <Button
          size="xs"
          variant="secondary"
          onClick={() => openTaskPage({ autoEvolveView: 'decisions' })}
        >
          {translate(
            'auto.components.auto-evolve-center.attention.moreAlerts',
            '+{{count}} more Auto Evolve alerts',
            { count: overflow }
          )}
        </Button>
      ) : null}
    </div>
  )
}
