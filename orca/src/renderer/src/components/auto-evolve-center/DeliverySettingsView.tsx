import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveCenterSnapshot,
  AutoEvolveDeliveryPolicyEntry
} from '../../../../shared/auto-evolve-center-types'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import { describeDeliverAgentsForHost } from '@/lib/task-workbench/task-workbench-deliver-model-field'
import { readLocalDeliverModelField } from '@/lib/task-workbench/task-workbench-deliver-model-read'
import type { TaskWorkbenchDeliverModelField } from '@/lib/task-workbench/task-workbench-deliver-model-field'
import { useAppStore } from '@/store'
import type { AutoEvolveCenterModel } from './use-auto-evolve-center'
import {
  autoEvolveDeliveryDraftFromPolicy,
  autoEvolveDeliveryDraftToInput,
  autoEvolveDeliveryFixEntries,
  autoEvolveDeliveryModelValidity,
  type AutoEvolveDeliveryDraft
} from './auto-evolve-delivery-settings-model'
import { DeliveryPolicySummary } from './DeliveryPolicySummary'
import { DeliverySettingsEditor } from './DeliverySettingsEditor'

/**
 * AD2 (issue #697): per-project Auto Evolve delivery settings. The draft edits
 * the AD1 `deliveryPolicy` contract — agent/model/target/integration/allow/
 * concurrency/retry — persisted by the Center as `delivery-policy.json`.
 * Manual Task Workbench Deliver keeps its own last-choice
 * (`settings.deliveryModels`), shown read-only in its own section; saving
 * here never touches it, and a manual delivery never writes this policy.
 */
export function DeliverySettingsView({
  model,
  snapshot
}: {
  model: AutoEvolveCenterModel
  snapshot: AutoEvolveCenterSnapshot
}): React.JSX.Element {
  const entries = snapshot.delivery ?? []
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<AutoEvolveDeliveryDraft | null>(null)
  const [draftRepo, setDraftRepo] = useState<string | null>(null)
  const [modelField, setModelField] = useState<
    TaskWorkbenchDeliverModelField | null | undefined
  >(undefined)
  const [modelNonce, setModelNonce] = useState(0)
  const { pending, saveDelivery } = model

  const detectedAgentIds = useAppStore((state) => state.detectedAgentIds)
  const settings = useAppStore((state) => state.settings)
  const manualModels = settings?.deliveryModels ?? {}
  const { agents, resolvedAgent } = useMemo(
    () =>
      describeDeliverAgentsForHost({
        detectedAgentIds,
        disabledTuiAgents: settings?.disabledTuiAgents,
        defaultTuiAgent: settings?.defaultTuiAgent
      }),
    [detectedAgentIds, settings?.disabledTuiAgents, settings?.defaultTuiAgent]
  )

  const entry: AutoEvolveDeliveryPolicyEntry | null = entries.length
    ? (entries.find((item) => item.repo === selectedRepo) ?? entries[0])
    : null

  // Editing is bound to the project it was started on: a project switch (or a
  // snapshot that drops the project) ends the edit without a reset effect.
  const editingActive = editing && draftRepo !== null && draftRepo === (entry?.repo ?? null)

  const policy = entry?.policy ?? null
  // The model read follows the agent being edited, or the saved policy's
  // agent in view mode, so a stale persisted model still surfaces a fix entry.
  const effectiveAgent = editingActive ? (draft?.agent ?? null) : (policy?.agent ?? null)
  useEffect(() => {
    // Only known launch agents have a model field; anything else (including a
    // stored agent this host no longer detects) reports `null` → fix entry.
    if (effectiveAgent === null || !isTuiAgent(effectiveAgent)) {
      setModelField(effectiveAgent === null ? undefined : null)
      return
    }
    let cancelled = false
    setModelField(undefined)
    void readLocalDeliverModelField(effectiveAgent).then((field) => {
      if (!cancelled) {
        setModelField(field ?? null)
      }
    })
    return () => {
      cancelled = true
    }
  }, [effectiveAgent, modelNonce, entry?.repo])

  const validityDraft = editingActive ? draft : policy ? autoEvolveDeliveryDraftFromPolicy(policy) : null
  const modelValidity = autoEvolveDeliveryModelValidity(validityDraft, modelField)
  const fixes = entry
    ? autoEvolveDeliveryFixEntries(entry, editingActive ? draft : null, modelValidity)
    : []
  const saving = entry ? pending.has(`delivery-save:${entry.repo}`) : false

  const startEditing = (): void => {
    if (!entry) {
      return
    }
    setDraft(autoEvolveDeliveryDraftFromPolicy(entry.policy))
    setDraftRepo(entry.repo)
    setEditing(true)
  }

  const stopEditing = (): void => {
    setEditing(false)
    setDraft(null)
    setDraftRepo(null)
  }

  const save = async (): Promise<void> => {
    if (!entry || !draft || draftRepo !== entry.repo || saving) {
      return
    }
    const ok = await saveDelivery(entry.repo, autoEvolveDeliveryDraftToInput(draft, entry.repo))
    if (ok) {
      stopEditing()
    }
  }

  // A pinned model that is not among the ready options (or whose host read is
  // unproven) stays visible as its own option — the select must reflect the
  // draft, not silently fall back to "Agent default".
  const readyModelOptions = modelField?.state === 'ready' ? modelField.options : []
  const pinnedModel = draft?.model ?? null
  const modelOptions =
    pinnedModel !== null && !readyModelOptions.some((option) => option.id === pinnedModel)
      ? [
          ...readyModelOptions,
          {
            id: pinnedModel,
            label: `${pinnedModel} (${
              modelField?.state === 'ready' ? 'unavailable' : 'unverified'
            })`
          }
        ]
      : readyModelOptions

  if (entries.length === 0) {
    return (
      <div
        className="ae-card flex flex-col gap-1 px-4 py-6 text-center"
        data-testid="auto-evolve-delivery-settings"
      >
        <p className="text-[12.5px] font-medium text-foreground/90">
          {translate(
            'auto.components.auto-evolve-center.delivery.noProjects',
            'No Auto Evolve projects'
          )}
        </p>
        <p className="text-[11.5px] text-muted-foreground">
          {translate(
            'auto.components.auto-evolve-center.delivery.noProjectsHint',
            'Authorize a project for Auto Evolve first; delivery is configured per project.'
          )}
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4" data-testid="auto-evolve-delivery-settings">
      <div className="ae-card flex flex-wrap items-center gap-2 px-3.5 py-2.5">
        <select
          value={entry?.repo ?? ''}
          onChange={(event) => {
            setSelectedRepo(event.target.value)
            stopEditing()
          }}
          className="h-7 rounded-md border border-[var(--ae-line)] bg-[var(--ae-surface-inner)] px-2 font-mono text-[11.5px] text-foreground/90"
          aria-label={translate('auto.components.auto-evolve-center.delivery.project', 'Project')}
        >
          {entries.map((item) => (
            <option key={item.repo} value={item.repo}>
              {item.project || item.repo}
            </option>
          ))}
        </select>
        {entry ? (
          <span
            className={`ae-pill ${entry.configured ? 'ae-pill--success' : 'ae-pill--neutral'} ae-pill--xs`}
            data-testid="ae-delivery-configured"
          >
            {entry.configured
              ? translate(
                  'auto.components.auto-evolve-center.delivery.configured',
                  'Configured · revision {{revision}}',
                  { revision: policy?.revision ?? 0 }
                )
              : translate(
                  'auto.components.auto-evolve-center.delivery.manual',
                  'Manual delivery only'
                )}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1.5">
          {editingActive ? null : (
            <Button type="button" size="xs" variant="ghost" onClick={startEditing}>
              {translate('auto.components.auto-evolve-center.delivery.edit', 'Edit delivery')}
            </Button>
          )}
        </span>
      </div>

      {entry && !editingActive ? <DeliveryPolicySummary entry={entry} /> : null}

      {entry && !editingActive && fixes.length > 0 ? (
        <section
          className="ae-card flex flex-col gap-2 px-4 py-3"
          data-testid="ae-delivery-fixes-view"
        >
          <ul className="flex flex-col gap-1">
            {fixes.map((fix) => (
              <li key={fix.id} className="text-[11.5px] text-status-warning">
                {fix.message}
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-1.5">
            <Button type="button" size="xs" variant="ghost" onClick={startEditing}>
              {translate('auto.components.auto-evolve-center.delivery.edit', 'Edit delivery')}
            </Button>
            {fixes.some((fix) => fix.id === 'model-unverified') ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setModelNonce((value) => value + 1)}
              >
                {translate('auto.components.auto-evolve-center.delivery.retryModels', 'Retry')}
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}

      {entry && editingActive && draft ? (
        <DeliverySettingsEditor
          draft={draft}
          agents={agents}
          resolvedAgent={resolvedAgent}
          modelField={modelField}
          modelOptions={modelOptions}
          fixes={fixes}
          saving={saving}
          onDraftChange={setDraft}
          onRetryModels={() => setModelNonce((value) => value + 1)}
          onCancel={stopEditing}
          onSave={() => void save()}
        />
      ) : null}

      {entry ? (
        <section className="ae-card flex flex-col gap-1 px-4 py-3">
          <h3 className="text-xs font-semibold text-foreground">
            {translate(
              'auto.components.auto-evolve-center.delivery.manualTitle',
              'Manual Deliver defaults'
            )}
          </h3>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.delivery.manualHint',
              'Per-agent last choice used by a manual Task Workbench Deliver. It never changes the auto policy above, and auto delivery never rewrites it.'
            )}
          </p>
          {agents.length === 0 ? (
            <p className="text-[11.5px] text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.delivery.noAgents',
                'No delivery-capable agent is detected on this host.'
              )}
            </p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {agents.map((agent) => (
                <li key={agent} className="flex items-baseline gap-2 text-[11.5px]">
                  <span className="w-24 font-mono text-foreground/90">{agent}</span>
                  <span className="font-mono text-muted-foreground">
                    {manualModels[agent] ??
                      translate(
                        'auto.components.auto-evolve-center.delivery.agentDefault',
                        'Agent default'
                      )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  )
}
