import React from 'react'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { getAgentLabel } from '@/lib/agent-catalog'
import { translate } from '@/i18n/i18n'
import type { TuiAgent } from '../../../../shared/tui-agent'

/**
 * The confirmation's agent picker and its per-agent model row (issues #244,
 * #250, #289).
 *
 * Why a separate file: the panel was already at its max-lines budget, and
 * these two rows are the only part that depends on which agent is picked.
 * Keeping them here also pins the rule they share — the model row always
 * belongs to the agent above it, so a value picked for one agent's namespace
 * is never offered under another.
 *
 * The model row is a Select, not free text (issue #289): the options are the
 * executing host's quota-routing launch ids — or, on hosts without that
 * config, its #250 configured/discovered models — plus the "Agent default"
 * sentinel that submits as no `--model` at all. Loading, empty-reason,
 * source and error states are stated under the row; nothing here reads a
 * store or decides eligibility.
 */

/** One agent's model row, mirroring `TaskWorkbenchDeliverModelField` in
 *  `lib/task-workbench/task-workbench-deliver-model-field.ts` — redeclared
 *  here so this props-in/callbacks-out file keeps no data-edge import. */
export type TaskWorkbenchDeliverAgentModelField = {
  agent: TuiAgent
  state: 'loading' | 'ready' | 'error'
  options: readonly { id: string; label: string }[]
  defaultModel?: string
  source?: 'quota-routing' | 'host-config'
  emptyReason?: 'no-candidates' | 'all-disabled' | 'unmapped' | 'unavailable'
}

/** The agent picker's whole input: the executing host's detected-and-enabled
 *  candidates, the launcher's own resolution as the opening value, and each
 *  candidate's model row. */
export type TaskWorkbenchDeliverAgentField = {
  agents: readonly TuiAgent[]
  resolvedAgent: TuiAgent | null
  modelFields: Partial<Record<TuiAgent, TaskWorkbenchDeliverAgentModelField>>
}

const AGENT_LABEL_ID = 'task-workbench-deliver-agent-label'
const MODEL_LABEL_ID = 'task-workbench-deliver-model-label'

/** Radix Select cannot hold an empty-string item, so "Agent default" — which
 *  submits as `''`, i.e. no `--model` flag — gets a sentinel that cannot
 *  collide with a real launch id. */
const AGENT_DEFAULT_VALUE = '__orca_agent_default__'

const EMPTY_REASON_COPY: Record<
  NonNullable<TaskWorkbenchDeliverAgentModelField['emptyReason']>,
  { key: string; fallback: string }
> = {
  'no-candidates': {
    key: 'modelEmptyNoCandidates',
    fallback: 'No quota-routing candidates for this agent.'
  },
  'all-disabled': {
    key: 'modelEmptyAllDisabled',
    fallback: 'All candidates for this agent are disabled.'
  },
  unmapped: {
    key: 'modelEmptyUnmapped',
    fallback: 'Enabled candidates cannot be mapped to a launchable model.'
  },
  unavailable: {
    key: 'modelEmptyUnavailable',
    fallback: "This host reported no models for this agent."
  }
}

type TaskWorkbenchDeliverAgentRowProps = {
  field: TaskWorkbenchDeliverAgentField
  /** The current pick; undefined only while no agent is selected. */
  agent: TuiAgent | undefined
  model: string
  submitting: boolean
  onAgentChange: (next: string) => void
  onModelChange: (next: string) => void
  /** Re-runs the executing host's model read after an error (issue #289). */
  onModelRetry?: () => void
}

export function TaskWorkbenchDeliverAgentRow({
  field,
  agent,
  model,
  submitting,
  onAgentChange,
  onModelChange,
  onModelRetry
}: TaskWorkbenchDeliverAgentRowProps): React.JSX.Element {
  const modelField = agent === undefined ? undefined : field.modelFields[agent]
  const emptyReasonCopy = modelField?.emptyReason
    ? EMPTY_REASON_COPY[modelField.emptyReason]
    : undefined
  return (
    <>
      {/* Agent picker (issue #250): the executing host's detected-and-enabled
          agents, opening on the launcher's own resolution. It never gates
          submit — the launcher re-validates the pick and reports
          'agent-unavailable' when it went stale while open. */}
      {field.agents.length > 0 ? (
        <div className="flex items-center gap-2">
          <span id={AGENT_LABEL_ID} className="w-16 shrink-0 text-muted-foreground">
            {translate('auto.components.TaskWorkbenchDeliver.agent', 'Agent')}
          </span>
          <Select value={agent ?? ''} onValueChange={onAgentChange} disabled={submitting}>
            <SelectTrigger
              id="task-workbench-deliver-agent"
              data-testid="task-workbench-deliver-agent"
              aria-labelledby={AGENT_LABEL_ID}
              className="h-7 flex-1"
            >
              <SelectValue
                placeholder={translate(
                  'auto.components.TaskWorkbenchDeliver.agentPlaceholder',
                  'Choose an agent'
                )}
              />
            </SelectTrigger>
            <SelectContent>
              {field.agents.map((candidate) => (
                <SelectItem key={candidate} value={candidate}>
                  {getAgentLabel(candidate)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}

      {/* Optional model override: rendered only for the picked agent whose
          catalog applies a launch-time model flag. The Select offers the
          executing host's launch ids plus "Agent default" (sentinel → '' →
          no --model). While the host read is in flight the row is disabled;
          an error keeps "Agent default" launchable and offers retry; an
          empty ready list states why under the row. */}
      {modelField ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <span id={MODEL_LABEL_ID} className="w-16 shrink-0 text-muted-foreground">
              {translate('auto.components.TaskWorkbenchDeliver.model', 'Model')}
            </span>
            <Select
              value={
                modelField.state === 'loading'
                  ? ''
                  : model === ''
                    ? AGENT_DEFAULT_VALUE
                    : model
              }
              onValueChange={(next) =>
                onModelChange(next === AGENT_DEFAULT_VALUE ? '' : next)
              }
              disabled={submitting || modelField.state === 'loading'}
            >
              <SelectTrigger
                id="task-workbench-deliver-model"
                data-testid="task-workbench-deliver-model"
                aria-labelledby={MODEL_LABEL_ID}
                className="h-7 flex-1"
              >
                <SelectValue
                  placeholder={translate(
                    'auto.components.TaskWorkbenchDeliver.modelLoading',
                    'Loading models…'
                  )}
                />
              </SelectTrigger>
              <SelectContent data-testid="task-workbench-deliver-model-options">
                <SelectItem value={AGENT_DEFAULT_VALUE}>
                  {translate(
                    'auto.components.TaskWorkbenchDeliver.modelDefault',
                    'Agent default'
                  )}
                </SelectItem>
                {modelField.options.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.label === option.id ? (
                      option.id
                    ) : (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">{option.label}</span>
                        <span className="truncate text-muted-foreground">{option.id}</span>
                      </span>
                    )}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {modelField.state === 'loading' ? null : modelField.state === 'error' ? (
            <p className="flex items-center gap-2 pl-[4.5rem] text-[11px] text-muted-foreground">
              <span data-testid="task-workbench-deliver-model-error">
                {translate(
                  'auto.components.TaskWorkbenchDeliver.modelReadError',
                  "Could not read this host's model list."
                )}
              </span>
              {onModelRetry ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="task-workbench-deliver-model-retry"
                  onClick={onModelRetry}
                >
                  {translate('auto.components.TaskWorkbenchDeliver.modelRetry', 'Retry')}
                </Button>
              ) : null}
            </p>
          ) : (
            <>
              {modelField.source === 'host-config' ? (
                <p
                  data-testid="task-workbench-deliver-model-source"
                  className="pl-[4.5rem] text-[11px] text-muted-foreground"
                >
                  {translate(
                    'auto.components.TaskWorkbenchDeliver.modelSourceHostConfig',
                    "Models reported by this host's agent configuration."
                  )}
                </p>
              ) : null}
              {emptyReasonCopy ? (
                <p
                  data-testid="task-workbench-deliver-model-empty"
                  className="pl-[4.5rem] text-[11px] text-muted-foreground"
                >
                  {translate(
                    `auto.components.TaskWorkbenchDeliver.${emptyReasonCopy.key}`,
                    emptyReasonCopy.fallback
                  )}
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </>
  )
}
