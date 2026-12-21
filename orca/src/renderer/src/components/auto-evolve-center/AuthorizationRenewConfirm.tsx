import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveRun } from '../../../../shared/auto-evolve-center-types'
import { runProject } from './auto-evolve-center-model'

const DEFAULT_RENEW_DURATION_HOURS = 12

export type AuthorizationRenewKind = 'exhausted' | 'expired'

function renewHintText(kind: AuthorizationRenewKind): string {
  return kind === 'expired'
    ? translate(
        'auto.components.auto-evolve-center.authorizationRenew.expiredHint',
        'Authorization expired — confirm renewal to resume automatic processing.'
      )
    : translate(
        'auto.components.auto-evolve-center.authorizationRenew.exhaustedHint',
        'Start limit reached — confirm renewal to continue automatic processing.'
      )
}

function renewBadgeText(kind: AuthorizationRenewKind): string {
  return kind === 'expired'
    ? translate('auto.components.auto-evolve-center.authorizationRenew.expiredBadge', 'Expired')
    : translate(
        'auto.components.auto-evolve-center.authorizationRenew.exhaustedBadge',
        'Limit reached'
      )
}

/** Shared explicit-confirmation banner for bounded authorization renewal (#402). */
export function AuthorizationRenewBanner({
  run,
  kind,
  pending,
  onRenewAuthorization
}: {
  run: AutoEvolveRun
  kind: AuthorizationRenewKind
  pending: boolean
  onRenewAuthorization: (
    repo: string,
    options?: { maxStarts?: number; durationHours?: number }
  ) => Promise<boolean>
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const maxStarts = run.maxStarts
  const durationHours = DEFAULT_RENEW_DURATION_HOURS

  const submit = async (): Promise<void> => {
    const ok = await onRenewAuthorization(run.repo, { maxStarts, durationHours })
    if (ok) {
      setConfirming(false)
    }
  }

  return (
    <div
      className="ae-pending ae-pending--decision flex flex-col gap-2 px-3 py-2 text-xs"
      data-testid={`authorization-renew-${run.repo}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="ae-pill ae-pill--warning">{renewBadgeText(kind)}</span>
          <span className="font-medium text-foreground">{renewHintText(kind)}</span>
          <span className="text-[11px] text-muted-foreground">{runProject(run)}</span>
        </div>
        {!confirming ? (
          <Button
            size="xs"
            variant="default"
            disabled={pending}
            onClick={() => setConfirming(true)}
          >
            {translate(
              'auto.components.auto-evolve-center.authorizationRenew.button',
              'Renew authorization'
            )}
          </Button>
        ) : null}
      </div>
      {confirming ? (
        <div className="ae-inner flex flex-col gap-2 rounded-md p-2.5">
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.authorizationRenew.confirmHint',
              'Project {{project}} · maxStarts {{maxStarts}} · duration {{hours}}h · write scope stays worktree-only.',
              { project: runProject(run), maxStarts, hours: durationHours }
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button size="xs" disabled={pending} onClick={() => void submit()}>
              {translate(
                'auto.components.auto-evolve-center.authorizationRenew.confirm',
                'Confirm renewal'
              )}
            </Button>
            <Button size="xs" variant="ghost" disabled={pending} onClick={() => setConfirming(false)}>
              {translate('auto.components.auto-evolve-center.activity.cancel', 'Cancel')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
