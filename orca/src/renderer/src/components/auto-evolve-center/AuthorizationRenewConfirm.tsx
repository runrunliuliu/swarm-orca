import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import {
  AUTO_EVOLVE_AUTHORIZATION_MAX_STARTS,
  type AutoEvolveRun
} from '../../../../shared/auto-evolve-center-types'
import { runProject } from './auto-evolve-center-model'

const DEFAULT_RENEW_DURATION_HOURS = 12

function parseRenewMaxStarts(value: string): number | null {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) {
    return null
  }
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) &&
    parsed >= 1 &&
    parsed <= AUTO_EVOLVE_AUTHORIZATION_MAX_STARTS
    ? parsed
    : null
}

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
  const [maxStartsDraft, setMaxStartsDraft] = useState<string | null>(null)
  const maxStartsValue = maxStartsDraft ?? String(run.maxStarts)
  const maxStarts = parseRenewMaxStarts(maxStartsValue)
  const durationHours = DEFAULT_RENEW_DURATION_HOURS

  const closeConfirmation = (): void => {
    setMaxStartsDraft(null)
    setConfirming(false)
  }

  const submit = async (): Promise<void> => {
    if (maxStarts === null) {
      return
    }
    const ok = await onRenewAuthorization(run.repo, { maxStarts, durationHours })
    if (ok) {
      closeConfirmation()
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
            onClick={() => {
              setMaxStartsDraft(null)
              setConfirming(true)
            }}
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
          <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.authorizationRenew.maxStartsLabel',
              'Max starts'
            )}
            <Input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={maxStartsValue}
              onChange={(event) => setMaxStartsDraft(event.target.value)}
              aria-invalid={maxStarts === null}
              className="h-7 w-24"
            />
          </label>
          {maxStarts === null ? (
            <p className="text-[11px] text-destructive">
              {translate(
                'auto.components.auto-evolve-center.authorizationRenew.maxStartsInvalid',
                'Enter a whole number from 1 to {{max}}.',
                { max: AUTO_EVOLVE_AUTHORIZATION_MAX_STARTS }
              )}
            </p>
          ) : null}
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.authorizationRenew.confirmHint',
              'Project {{project}} · maxStarts {{maxStarts}} · duration {{hours}}h · write scope stays worktree-only.',
              {
                project: runProject(run),
                maxStarts: maxStarts ?? '—',
                hours: durationHours
              }
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              disabled={pending || maxStarts === null}
              onClick={() => void submit()}
            >
              {translate(
                'auto.components.auto-evolve-center.authorizationRenew.confirm',
                'Confirm renewal'
              )}
            </Button>
            <Button size="xs" variant="ghost" disabled={pending} onClick={closeConfirmation}>
              {translate('auto.components.auto-evolve-center.activity.cancel', 'Cancel')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
