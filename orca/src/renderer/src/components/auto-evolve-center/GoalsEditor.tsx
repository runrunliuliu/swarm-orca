import { useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveGoal,
  AutoEvolveGoalPriority
} from '../../../../shared/auto-evolve-center-types'
import { goalPriorityPillClass, nextGoalDraftId } from './auto-evolve-goals-model'

const PRIORITIES: readonly AutoEvolveGoalPriority[] = ['P0', 'P1', 'P2', 'P3']

let nextRowKey = 0
function newRowKey(): string {
  nextRowKey += 1
  return `goal-row-${nextRowKey}`
}

function toGoalPriority(value: string): AutoEvolveGoalPriority {
  return PRIORITIES.find((priority) => priority === value) ?? 'P2'
}

function splitTerms(value: string): string[] {
  return value
    .split(',')
    .map((term) => term.trim())
    .filter(Boolean)
}

function joinTerms(terms: readonly string[]): string {
  return terms.join(', ')
}

function updateGoal(
  goals: readonly AutoEvolveGoal[],
  index: number,
  patch: Partial<AutoEvolveGoal>
): AutoEvolveGoal[] {
  return goals.map((goal, i) => (i === index ? { ...goal, ...patch } : goal))
}

function GoalEditorRow({
  goal,
  index,
  onChange,
  onRemove
}: {
  goal: AutoEvolveGoal
  index: number
  onChange: (patch: Partial<AutoEvolveGoal>) => void
  onRemove: () => void
}): React.JSX.Element {
  return (
    <div className="ae-inner flex flex-col gap-2 rounded-md px-3 py-2.5">
      <div className="flex items-center gap-2">
        <Input
          value={goal.id}
          onChange={(event) => onChange({ id: event.target.value })}
          placeholder={translate('auto.components.auto-evolve-center.goals.id', 'goal-id')}
          className="w-28"
          aria-label={translate('auto.components.auto-evolve-center.goals.id', 'goal-id')}
        />
        <Select
          value={goal.priority}
          onValueChange={(value) => onChange({ priority: toGoalPriority(value) })}
        >
          <SelectTrigger className="w-20" aria-label="priority">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PRIORITIES.map((priority) => (
              <SelectItem key={priority} value={priority}>
                <span className={`ae-pill ae-pill--xs ${goalPriorityPillClass(priority)}`}>
                  {priority}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <input
            type="checkbox"
            checked={goal.deferred}
            onChange={(event) =>
              onChange({
                deferred: event.target.checked,
                reason: event.target.checked ? (goal.reason ?? '') : null
              })
            }
          />
          {translate('auto.components.auto-evolve-center.goals.deferred', 'Deferred')}
        </label>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          aria-label={translate('auto.components.auto-evolve-center.goals.remove', 'Remove goal')}
          onClick={onRemove}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
      <Input
        value={goal.title}
        onChange={(event) => onChange({ title: event.target.value })}
        placeholder={translate('auto.components.auto-evolve-center.goals.title', 'Goal title')}
      />
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
        <Input
          value={joinTerms(goal.match.labels)}
          onChange={(event) =>
            onChange({ match: { ...goal.match, labels: splitTerms(event.target.value) } })
          }
          placeholder={translate('auto.components.auto-evolve-center.goals.labels', 'Labels')}
        />
        <Input
          value={joinTerms(goal.match.keywords)}
          onChange={(event) =>
            onChange({ match: { ...goal.match, keywords: splitTerms(event.target.value) } })
          }
          placeholder={translate('auto.components.auto-evolve-center.goals.keywords', 'Keywords')}
        />
        <Input
          value={joinTerms(goal.metrics)}
          onChange={(event) => onChange({ metrics: splitTerms(event.target.value) })}
          placeholder={translate('auto.components.auto-evolve-center.goals.metrics', 'Metrics')}
        />
      </div>
      {goal.deferred ? (
        <Input
          value={goal.reason ?? ''}
          onChange={(event) => onChange({ reason: event.target.value })}
          placeholder={translate(
            'auto.components.auto-evolve-center.goals.reason',
            'Why this goal is deferred'
          )}
        />
      ) : null}
      <span className="text-[10px] text-muted-foreground/70">#{index + 1}</span>
    </div>
  )
}

/** AE-14 goals editor: edits a draft of the project's goal list; saving appends
 *  a new version through `goals-save`. Goals never change admission. */
export function GoalsEditor({
  goals,
  onChange
}: {
  goals: readonly AutoEvolveGoal[]
  onChange: (goals: AutoEvolveGoal[]) => void
}): React.JSX.Element {
  // Row keys stay stable while the user edits ids; goals can be reordered only
  // by add/remove, which keeps the parallel array in sync.
  const [rowKeys, setRowKeys] = useState<readonly string[]>(() =>
    goals.map(() => newRowKey())
  )
  return (
    <div className="flex flex-col gap-2">
      {goals.map((goal, index) => (
        <GoalEditorRow
          key={rowKeys[index] ?? goal.id}
          goal={goal}
          index={index}
          onChange={(patch) => onChange(updateGoal(goals, index, patch))}
          onRemove={() => {
            setRowKeys((previous) => previous.filter((_, i) => i !== index))
            onChange(goals.filter((_, i) => i !== index))
          }}
        />
      ))}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start"
        onClick={() => {
          setRowKeys((previous) => [...previous, newRowKey()])
          onChange([
            ...goals,
            {
              id: nextGoalDraftId(goals),
              title: '',
              priority: 'P2',
              match: { labels: [], keywords: [] },
              metrics: [],
              deferred: false,
              reason: null
            }
          ])
        }}
      >
        <Plus className="size-3.5" />
        {translate('auto.components.auto-evolve-center.goals.add', 'Add goal')}
      </Button>
    </div>
  )
}
