import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import {
  AUTO_EVOLVE_DELIVERY_ALLOW_KEYS,
  type AutoEvolveDeliveryIntegration
} from '../../../../shared/auto-evolve-delivery-contract'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { TaskWorkbenchDeliverModelField } from '@/lib/task-workbench/task-workbench-deliver-model-field'
import {
  autoEvolveDeliveryDraftForAgent,
  type AutoEvolveDeliveryDraft,
  type AutoEvolveDeliveryFixEntry
} from './auto-evolve-delivery-settings-model'
import { deliveryAllowLabel, deliveryIntegrationLabel } from './delivery-settings-labels'

const INTEGRATIONS: readonly AutoEvolveDeliveryIntegration[] = [
  'pr',
  'local-merge',
  'squash'
]

/** The editable form for one project's delivery policy (issue #697). Every
 *  change goes through `onDraftChange`; the parent owns persistence. */
export function DeliverySettingsEditor({
  draft,
  agents,
  resolvedAgent,
  modelField,
  modelOptions,
  fixes,
  saving,
  onDraftChange,
  onRetryModels,
  onCancel,
  onSave
}: {
  draft: AutoEvolveDeliveryDraft
  agents: readonly TuiAgent[]
  resolvedAgent: TuiAgent | null
  modelField: TaskWorkbenchDeliverModelField | null | undefined
  modelOptions: { id: string; label: string }[]
  fixes: AutoEvolveDeliveryFixEntry[]
  saving: boolean
  onDraftChange: (draft: AutoEvolveDeliveryDraft) => void
  onRetryModels: () => void
  onCancel: () => void
  onSave: () => void
}): React.JSX.Element {
  // A stored agent this host no longer detects stays selectable (marked
  // unavailable) so saving an unrelated field never silently drops it.
  const draftAgent = draft.agent
  const agentOptions: readonly string[] =
    draftAgent !== null && !agents.some((agent) => agent === draftAgent)
      ? [...agents, draftAgent]
      : agents

  return (
    <section className="ae-card flex flex-col gap-3 px-4 py-3" data-testid="ae-delivery-editor">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-[11.5px] text-foreground/90">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => onDraftChange({ ...draft, enabled: event.target.checked })}
          />
          {translate('auto.components.auto-evolve-center.delivery.enable', 'Enable auto delivery')}
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {translate('auto.components.auto-evolve-center.delivery.agent', 'Agent')}
          <select
            value={draft.agent ?? ''}
            onChange={(event) => {
              const next = event.target.value
              onDraftChange(autoEvolveDeliveryDraftForAgent(draft, next === '' ? null : next))
            }}
            className="h-7 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 text-[11.5px] text-foreground/90"
          >
            <option value="">
              {translate('auto.components.auto-evolve-center.delivery.agentAny', 'Any / launcher default')}
            </option>
            {agentOptions.map((agent) => (
              <option key={agent} value={agent}>
                {agent}
                {agents.some((known) => known === agent)
                  ? ''
                  : translate(
                      'auto.components.auto-evolve-center.delivery.agentUnavailable',
                      ' (unavailable)'
                    )}
                {agent === resolvedAgent
                  ? translate(
                      'auto.components.auto-evolve-center.delivery.agentResolved',
                      ' (launcher default)'
                    )
                  : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {translate('auto.components.auto-evolve-center.delivery.model', 'Model')}
          <select
            value={draft.model ?? ''}
            disabled={draft.agent === null || modelField === undefined}
            onChange={(event) =>
              onDraftChange({ ...draft, model: event.target.value === '' ? null : event.target.value })
            }
            className="h-7 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 text-[11.5px] text-foreground/90"
          >
            <option value="">
              {translate(
                'auto.components.auto-evolve-center.delivery.modelDefault',
                'Agent default'
              )}
            </option>
            {modelOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {modelField?.state === 'error' ? (
          <Button type="button" size="xs" variant="ghost" onClick={onRetryModels}>
            {translate('auto.components.auto-evolve-center.delivery.retryModels', 'Retry')}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {translate('auto.components.auto-evolve-center.delivery.remote', 'Remote')}
          <input
            value={draft.remote}
            onChange={(event) => onDraftChange({ ...draft, remote: event.target.value })}
            className="h-7 w-28 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 font-mono text-[11.5px] text-foreground/90"
          />
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {translate('auto.components.auto-evolve-center.delivery.branch', 'Branch')}
          <input
            value={draft.branch}
            onChange={(event) => onDraftChange({ ...draft, branch: event.target.value })}
            className="h-7 w-36 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 font-mono text-[11.5px] text-foreground/90"
            placeholder="main"
          />
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {translate('auto.components.auto-evolve-center.delivery.integration', 'Integration')}
          <select
            value={draft.integration}
            onChange={(event) => {
              const next = INTEGRATIONS.find((mode) => mode === event.target.value)
              if (next) {
                onDraftChange({ ...draft, integration: next })
              }
            }}
            className="h-7 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 text-[11.5px] text-foreground/90"
          >
            {INTEGRATIONS.map((mode) => (
              <option key={mode} value={mode}>
                {deliveryIntegrationLabel(mode)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.delivery.maxConcurrent',
            'Max concurrent'
          )}
          <input
            type="number"
            min={1}
            value={draft.maxConcurrent}
            onChange={(event) =>
              onDraftChange({
                ...draft,
                maxConcurrent: Math.max(1, Math.floor(Number(event.target.value) || 1))
              })
            }
            className="h-7 w-16 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 text-[11.5px] text-foreground/90"
          />
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.delivery.maxRetries',
            'Max retries'
          )}
          <input
            type="number"
            min={0}
            value={draft.maxRetries}
            onChange={(event) =>
              onDraftChange({
                ...draft,
                maxRetries: Math.max(0, Math.floor(Number(event.target.value) || 0))
              })
            }
            className="h-7 w-16 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 text-[11.5px] text-foreground/90"
          />
        </label>
      </div>

      <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <legend className="sr-only">
          {translate(
            'auto.components.auto-evolve-center.delivery.allowedActions',
            'Allowed delivery actions'
          )}
        </legend>
        {AUTO_EVOLVE_DELIVERY_ALLOW_KEYS.map((key) => (
          <label
            key={key}
            className="flex items-center gap-1.5 text-[11.5px] text-foreground/90"
            title={translate(
              'auto.components.auto-evolve-center.delivery.allowHint',
              'Enabling auto delivery never turns these on by itself.'
            )}
          >
            <input
              type="checkbox"
              checked={draft.allow[key]}
              onChange={(event) =>
                onDraftChange({
                  ...draft,
                  allow: { ...draft.allow, [key]: event.target.checked }
                })
              }
            />
            {deliveryAllowLabel(key)}
          </label>
        ))}
      </fieldset>

      {fixes.length > 0 ? (
        <ul className="flex flex-col gap-1" data-testid="ae-delivery-fixes">
          {fixes.map((fix) => (
            <li key={fix.id} className="flex items-center gap-2 text-[11.5px] text-status-warning">
              <span>{fix.message}</span>
              {fix.id === 'model-invalid' && draft.model ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => onDraftChange({ ...draft, model: null })}
                >
                  {translate(
                    'auto.components.auto-evolve-center.delivery.clearModel',
                    'Clear model'
                  )}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex items-center gap-1.5">
        <Button type="button" size="xs" variant="ghost" onClick={onCancel} disabled={saving}>
          {translate('auto.components.auto-evolve-center.delivery.cancel', 'Cancel')}
        </Button>
        <Button type="button" size="xs" onClick={onSave} disabled={saving}>
          {saving
            ? translate('auto.components.auto-evolve-center.delivery.saving', 'Saving…')
            : translate('auto.components.auto-evolve-center.delivery.save', 'Save policy')}
        </Button>
      </div>
    </section>
  )
}
