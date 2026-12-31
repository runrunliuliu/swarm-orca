import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type { ComputeGuardrails } from '../../../../shared/compute-types'
import type { ComputeInvoke, ComputeProviderView } from './compute-panel-model'
import { providerCapabilities } from './compute-panel-model'

function parseOptionalNumber(value: string): number | undefined {
  const trimmed = value.trim()
  if (trimmed === '') {
    return undefined
  }
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * Guardrail editor: allowed tiers (union of installed providers' capabilities),
 * max concurrent sessions and idle auto-stop minutes. Writes go through
 * `guardrails.set`; an empty tier selection clears the restriction (the IPC
 * schema rejects an explicit empty array, so the field is omitted instead).
 */
export function ComputeGuardrailsSection({
  providers,
  guardrails,
  invoke,
  onChanged
}: {
  providers: readonly ComputeProviderView[]
  guardrails: ComputeGuardrails | null
  invoke: ComputeInvoke
  onChanged: () => void
}): React.JSX.Element {
  const tiers = useMemo(() => {
    const seen = new Map<string, string>()
    for (const provider of providers) {
      for (const tier of providerCapabilities(provider)?.tiers ?? []) {
        if (!seen.has(tier.id)) {
          seen.set(tier.id, tier.label || tier.id)
        }
      }
    }
    return [...seen.entries()].map(([id, label]) => ({ id, label }))
  }, [providers])

  const [allowedTiers, setAllowedTiers] = useState<string[]>(guardrails?.allowedTiers ?? [])
  const [maxConcurrent, setMaxConcurrent] = useState(
    guardrails?.maxConcurrentSessions?.toString() ?? ''
  )
  const [idleMinutes, setIdleMinutes] = useState(guardrails?.autoStopIdleMinutes?.toString() ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  // Why: the panel re-polls every 10s and hands down a fresh guardrails object
  // each tick; syncing unconditionally would clobber unsaved edits.
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (dirty) {
      return
    }
    setAllowedTiers(guardrails?.allowedTiers ?? [])
    setMaxConcurrent(guardrails?.maxConcurrentSessions?.toString() ?? '')
    setIdleMinutes(guardrails?.autoStopIdleMinutes?.toString() ?? '')
  }, [guardrails, dirty])

  const toggleTier = (tier: string): void => {
    setSaved(false)
    setDirty(true)
    setAllowedTiers((current) =>
      current.includes(tier) ? current.filter((entry) => entry !== tier) : [...current, tier]
    )
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    const next: ComputeGuardrails = {}
    if (allowedTiers.length > 0) {
      next.allowedTiers = allowedTiers
    }
    const max = parseOptionalNumber(maxConcurrent)
    if (max !== undefined) {
      next.maxConcurrentSessions = Math.floor(max)
    }
    const idle = parseOptionalNumber(idleMinutes)
    if (idle !== undefined) {
      next.autoStopIdleMinutes = idle
    }
    // Why: budgetLimit is CLI-configured only; guardrails.set replaces the
    // whole record, so omitting it here would silently clear the ceiling.
    if (guardrails?.budgetLimit) {
      next.budgetLimit = guardrails.budgetLimit
    }
    const response = await invoke('guardrails.set', next)
    setSaving(false)
    if (!response.ok) {
      setError(response.error.message)
      return
    }
    setDirty(false)
    setSaved(true)
    onChanged()
  }

  return (
    <section
      className="flex flex-col gap-2 rounded-md border border-border/60 p-2.5"
      data-testid="compute-guardrails"
    >
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        {translate('auto.components.right.sidebar.compute.guardrails', 'Guardrails')}
      </h3>

      {tiers.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-muted-foreground">
            {translate('auto.components.right.sidebar.compute.allowedTiers', 'Allowed tiers')}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {tiers.map((tier) => {
              const checked = allowedTiers.includes(tier.id)
              return (
                <label
                  key={tier.id}
                  className="flex cursor-pointer items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-[11px]"
                >
                  <input type="checkbox" checked={checked} onChange={() => toggleTier(tier.id)} />
                  {tier.label}
                </label>
              )
            })}
          </div>
        </div>
      ) : null}

      <div className="flex items-center gap-3">
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {translate('auto.components.right.sidebar.compute.maxConcurrent', 'Max concurrent')}
          <input
            type="number"
            min={0}
            className="w-16 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
            value={maxConcurrent}
            onChange={(event) => {
              setSaved(false)
              setDirty(true)
              setMaxConcurrent(event.target.value)
            }}
          />
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {translate('auto.components.right.sidebar.compute.idleStop', 'Idle auto-stop (min)')}
          <input
            type="number"
            min={0}
            className="w-16 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
            value={idleMinutes}
            onChange={(event) => {
              setSaved(false)
              setDirty(true)
              setIdleMinutes(event.target.value)
            }}
          />
        </label>
      </div>

      <div className="flex items-center gap-2">
        <Button size="xs" variant="outline" disabled={saving} onClick={() => void save()}>
          {saving
            ? translate('auto.components.right.sidebar.compute.saving', 'Saving…')
            : translate('auto.components.right.sidebar.compute.saveGuardrails', 'Save guardrails')}
        </Button>
        {saved ? (
          <span className="text-[11px] text-muted-foreground">
            {translate('auto.components.right.sidebar.compute.saved', 'Saved.')}
          </span>
        ) : null}
        {error ? <span className="text-[11px] text-destructive">{error}</span> : null}
      </div>
    </section>
  )
}
