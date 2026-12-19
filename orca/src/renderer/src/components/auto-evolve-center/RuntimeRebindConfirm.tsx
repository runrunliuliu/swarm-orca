import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { AutoEvolveStop } from '../../../../shared/auto-evolve-center-types'

export const DEFAULT_REBIND_REASON =
  'Orca restarted; rebind active authorization to current runtime'

export function runtimeRestartedHintText(): string {
  return translate(
    'auto.components.auto-evolve-center.activity.runtimeRestartedHint',
    'Orca restarted — rebind active authorization to the current runtime'
  )
}

export function rebindRuntimeButtonLabel(): string {
  return translate(
    'auto.components.auto-evolve-center.activity.rebindRuntime',
    'Rebind current runtime'
  )
}

/**
 * Shared explicit-confirmation form for runtime rebinding (#373).
 * Mounts only while confirming so cancelling and reopening always resets
 * `reason` back to `DEFAULT_REBIND_REASON`.
 */
export function RuntimeRebindConfirmForm({
  repo,
  pending,
  onConfirm,
  onCancel
}: {
  repo: string
  pending: boolean
  onConfirm: (repo: string, reason: string) => Promise<boolean>
  onCancel: () => void
}): React.JSX.Element {
  const [reason, setReason] = useState(DEFAULT_REBIND_REASON)

  const submit = async (): Promise<void> => {
    const trimmed = reason.trim()
    if (!repo || !trimmed) {
      return
    }
    const ok = await onConfirm(repo, trimmed)
    if (ok) {
      onCancel()
    }
  }

  return (
    <div className="ae-inner mt-1 flex flex-col gap-2 rounded-md p-2.5">
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.auto-evolve-center.activity.rebindConfirmHint',
          'Rebinding uses the main process runtimeId and verifies repo and providerIdentity; it never extends the deadline or resets starts used.'
        )}
      </p>
      <input
        type="text"
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        aria-label={translate(
          'auto.components.auto-evolve-center.activity.rebindReasonLabel',
          'Rebind reason'
        )}
        className="h-7 rounded border border-border bg-background px-2 text-xs text-foreground"
      />
      <div className="flex items-center gap-2">
        <Button size="xs" disabled={pending || !reason.trim()} onClick={() => void submit()}>
          {translate('auto.components.auto-evolve-center.activity.confirmRebind', 'Confirm rebind')}
        </Button>
        <Button size="xs" variant="ghost" disabled={pending} onClick={onCancel}>
          {translate('auto.components.auto-evolve-center.activity.cancel', 'Cancel')}
        </Button>
      </div>
    </div>
  )
}

/** Overview alert banner surfaced when a restart runtime-mismatch stop is active. */
export function RuntimeRebindBanner({
  stop,
  pending,
  onRebindRuntime
}: {
  stop: AutoEvolveStop
  pending: boolean
  onRebindRuntime: (repo: string, reason: string) => Promise<boolean>
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false)

  return (
    <div
      className="ae-pending ae-pending--decision flex flex-col gap-2 px-3 py-2 text-xs"
      data-testid={`overview-rebind-runtime-${stop.repo}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="ae-pill ae-pill--warning">
            {translate(
              'auto.components.auto-evolve-center.activity.runtimeRestartedBadge',
              'Runtime changed'
            )}
          </span>
          <span className="font-medium text-foreground">{runtimeRestartedHintText()}</span>
          {stop.project ? (
            <span className="text-[11px] text-muted-foreground">{stop.project}</span>
          ) : null}
        </div>
        {!confirming ? (
          <Button
            size="xs"
            variant="default"
            disabled={pending}
            onClick={() => setConfirming(true)}
          >
            {rebindRuntimeButtonLabel()}
          </Button>
        ) : null}
      </div>
      {confirming ? (
        <RuntimeRebindConfirmForm
          repo={stop.repo}
          pending={pending}
          onConfirm={onRebindRuntime}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </div>
  )
}
