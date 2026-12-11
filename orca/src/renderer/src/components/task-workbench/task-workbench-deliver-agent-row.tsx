import React from 'react'
import { Input } from '@/components/ui/input'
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
 * #250).
 *
 * Why a separate file: the panel was already at its max-lines budget, and
 * these two rows are the only part that depends on which agent is picked.
 * Keeping them here also pins the rule they share — the model row always
 * belongs to the agent above it, so a value typed for one agent's namespace is
 * never offered under another.
 *
 * Nothing here reads a store or decides eligibility: the host describes the
 * field, the panel owns the picked value, and the launcher re-validates it.
 */

/** One agent's model row: the ids to offer and the persisted default to
 *  prefill. 'options' already include the executing host's configured models
 *  (issue #250); a missing entry means that agent takes no model override. */
export type TaskWorkbenchDeliverAgentModelField = {
  options: readonly { id: string; label: string }[]
  defaultModel?: string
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
const MODEL_OPTIONS_ID = 'task-workbench-deliver-model-options'

type TaskWorkbenchDeliverAgentRowProps = {
  field: TaskWorkbenchDeliverAgentField
  /** The current pick; undefined only while no agent is selected. */
  agent: TuiAgent | undefined
  model: string
  submitting: boolean
  onAgentChange: (next: string) => void
  onModelChange: (next: string) => void
}

export function TaskWorkbenchDeliverAgentRow({
  field,
  agent,
  model,
  submitting,
  onAgentChange,
  onModelChange
}: TaskWorkbenchDeliverAgentRowProps): React.JSX.Element {
  const modelField = agent === undefined ? undefined : field.modelFields[agent]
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

      {/* Optional model override (issue #244): rendered only for the picked
          agent whose catalog applies a launch-time model flag — its options
          also carry the executing host's configured models (custom-local:*,
          issue #250). It is a hand-off parameter, not a second required input:
          empty means the agent's own default, and it never gates submit. The
          datalist offers the ids while free text stays legal, because the
          catalogs' unknownModelOptions make opaque ids launch-safe. */}
      {modelField ? (
        <div className="flex items-center gap-2">
          <span id={MODEL_LABEL_ID} className="w-16 shrink-0 text-muted-foreground">
            {translate('auto.components.TaskWorkbenchDeliver.model', 'Model')}
          </span>
          <Input
            id="task-workbench-deliver-model"
            data-testid="task-workbench-deliver-model"
            aria-labelledby={MODEL_LABEL_ID}
            list={MODEL_OPTIONS_ID}
            value={model}
            onChange={(event) => onModelChange(event.target.value)}
            placeholder={translate(
              'auto.components.TaskWorkbenchDeliver.modelPlaceholder',
              'Agent default'
            )}
            className="h-7 flex-1"
          />
          <datalist id={MODEL_OPTIONS_ID} data-testid="task-workbench-deliver-model-options">
            {modelField.options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </datalist>
        </div>
      ) : null}
    </>
  )
}
