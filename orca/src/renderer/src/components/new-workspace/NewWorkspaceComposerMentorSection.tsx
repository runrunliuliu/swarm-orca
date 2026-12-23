import React from 'react'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import AgentCombobox from '@/components/agent/AgentCombobox'
import type { AgentCatalogEntry } from '@/lib/agent-catalog'
import type { TuiAgent } from '../../../../shared/tui-agent'
import type { MentoredLaunchLayout } from '@/lib/swarm-launch-prompt'

const SEGMENT_CLASS =
  'flex h-7 flex-1 items-center justify-center gap-1.5 rounded-[5px] text-[12.5px] transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'

type NewWorkspaceComposerMentorSectionProps = {
  /** The Mentor agent; null until the user picks one (create stays blocked). */
  mentorAgent: TuiAgent | null
  onMentorAgentChange: (agent: TuiAgent | null) => void
  /** Receives the quota-routing recommendation's launch model for this one launch. */
  onRecommendedMentorSelect?: (agent: TuiAgent, profile: string) => void
  layout: MentoredLaunchLayout
  onLayoutChange: (layout: MentoredLaunchLayout) => void
  /** Same filtered catalog the Worker picker shows. */
  agents: AgentCatalogEntry[]
  /** Label of the Worker agent; null when none is picked yet. */
  workerAgentLabel: string | null
  /** Short, non-sensitive label of what the run starts from; null when unlinked. */
  taskSourceLabel: string | null
}

/**
 * The composer's Mentored-mode block: a second agent picker for the Mentor
 * plus the pane layout the pair launches into.
 *
 * The Mentor picker reuses quota routing at the `heavy` tier — the same tier
 * the Auto Evolve Reviewer asks for — so its Recommended row prefers `deep`
 * profiles, and `onRecommendedSelect` carries that one-shot model into the
 * Mentor's launch args while the Worker keeps its own selection.
 */
export function NewWorkspaceComposerMentorSection({
  mentorAgent,
  onMentorAgentChange,
  onRecommendedMentorSelect,
  layout,
  onLayoutChange,
  agents,
  workerAgentLabel,
  taskSourceLabel
}: NewWorkspaceComposerMentorSectionProps): React.JSX.Element {
  const mentorLabelId = React.useId()
  const layoutLabelId = React.useId()
  const segments: { layout: MentoredLaunchLayout; label: string }[] = [
    {
      layout: 'split',
      label: translate('auto.components.new.workspace.launch.mentored.layoutSplit', 'Side by side')
    },
    {
      layout: 'tabs',
      label: translate('auto.components.new.workspace.launch.mentored.layoutTabs', 'Two tabs')
    }
  ]

  return (
    <div className="space-y-2 pt-2.5" data-new-workspace-mentor>
      <div className="min-w-0 space-y-1">
        <span id={mentorLabelId} className="text-xs font-medium text-muted-foreground">
          {translate('auto.components.new.workspace.launch.mentored.mentor', 'Mentor')}
        </span>
        <AgentCombobox
          agents={agents}
          value={mentorAgent}
          onValueChange={onMentorAgentChange}
          {...(onRecommendedMentorSelect ? { onRecommendedSelect: onRecommendedMentorSelect } : {})}
          allowNarrowTrigger
          allowBlankTerminal={false}
          emptyLabel={translate(
            'auto.components.new.workspace.launch.mentored.mentorEmpty',
            'Pick a mentor'
          )}
          taskTier="heavy"
          triggerClassName="h-9 w-full min-w-0 border-input text-sm focus:border-ring focus:ring-[3px] focus:ring-ring/50"
        />
      </div>
      <div className="min-w-0 space-y-1">
        <span id={layoutLabelId} className="text-xs font-medium text-muted-foreground">
          {translate('auto.components.new.workspace.launch.mentored.layout', 'Layout')}
        </span>
        <div
          role="group"
          aria-labelledby={layoutLabelId}
          className="flex gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
        >
          {segments.map((segment) => (
            <button
              key={segment.layout}
              type="button"
              aria-pressed={layout === segment.layout}
              onClick={() => onLayoutChange(segment.layout)}
              className={cn(
                SEGMENT_CLASS,
                layout === segment.layout
                  ? 'bg-primary font-medium text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {segment.label}
            </button>
          ))}
        </div>
      </div>
      <p className="text-[12.5px] leading-relaxed text-muted-foreground">
        {translate(
          'auto.components.new.workspace.launch.mentored.summary',
          'Worker = {{value0}} · Mentor = {{value1}} · Layout = {{value2}} · Task source = {{value3}}',
          {
            value0:
              workerAgentLabel ??
              translate('auto.components.new.workspace.launch.mode.noAgent', 'no agent'),
            value1:
              (mentorAgent ? agents.find((agent) => agent.id === mentorAgent)?.label : null) ??
              translate('auto.components.new.workspace.launch.mentored.noMentor', 'not picked'),
            value2:
              layout === 'split'
                ? translate(
                    'auto.components.new.workspace.launch.mentored.layoutSplit',
                    'Side by side'
                  )
                : translate('auto.components.new.workspace.launch.mentored.layoutTabs', 'Two tabs'),
            value3:
              taskSourceLabel ??
              translate('auto.components.new.workspace.launch.mode.noTaskSource', 'not linked')
          }
        )}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground/80">
        {translate(
          'auto.components.new.workspace.launch.mentored.hint',
          'Creates the worktree, binds a lightweight Run, then opens both agents side by side and sends each its role prompt. The Mentor reviews checkpoints; it cannot write code or deliver.'
        )}
      </p>
      {mentorAgent === null ? (
        <p className="text-xs text-destructive">
          {translate(
            'auto.components.new.workspace.launch.mentored.mentorRequired',
            'Pick a Mentor agent to start a mentored workspace.'
          )}
        </p>
      ) : null}
    </div>
  )
}
