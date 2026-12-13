import React from 'react'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { TaskWorkbenchDeliverAgentField } from './task-workbench-deliver-agent-row'

/**
 * The confirmation's model value (issue #289): `''` means "Agent default"
 * (no `--model` flag). The dirty latch is what lets a late async host read
 * backfill the verified `defaultModel` without ever overwriting a value the
 * reader already picked; it resets only when the agent changes, matching the
 * rule that a model id belongs to one agent's namespace.
 */
export function useTaskWorkbenchDeliverModelValue(
  agentField: TaskWorkbenchDeliverAgentField | undefined,
  agent: TuiAgent | undefined
): {
  model: string
  onModelChange: (next: string) => void
  onAgentPicked: (picked: TuiAgent | undefined) => void
} {
  const [model, setModel] = React.useState(
    () =>
      (agent !== undefined ? agentField?.modelFields[agent]?.defaultModel : undefined) ?? ''
  )
  const dirtyRef = React.useRef(false)

  React.useEffect(() => {
    if (agent === undefined) {
      return
    }
    const field = agentField?.modelFields[agent]
    // A refresh (e.g. after `model-unavailable`) can drop the picked id from
    // the options; holding it would render a blank Select, so fall back to
    // the field's verified default ('' when there is none). A still-valid
    // pick — and an explicit default — stays.
    if (
      field?.state === 'ready' &&
      model !== '' &&
      !field.options.some((option) => option.id === model)
    ) {
      setModel(field.defaultModel ?? '')
      return
    }
    if (dirtyRef.current) {
      return
    }
    setModel(field?.defaultModel ?? '')
  }, [agentField, agent, model])

  const onModelChange = React.useCallback((next: string): void => {
    dirtyRef.current = true
    setModel(next)
  }, [])

  const onAgentPicked = React.useCallback(
    (picked: TuiAgent | undefined): void => {
      dirtyRef.current = false
      setModel(
        picked === undefined ? '' : (agentField?.modelFields[picked]?.defaultModel ?? '')
      )
    },
    [agentField]
  )

  return { model, onModelChange, onAgentPicked }
}
