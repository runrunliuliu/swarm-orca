import React from 'react'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import {
  parseSwarmMaxWorkers,
  type MentoredLaunchLayout,
  type NewWorkspaceLaunchMode
} from '@/lib/swarm-launch-prompt'
import type { PeerComposeHook } from '@/hooks/use-peer-compose'
import type { AgentCatalogEntry } from '@/lib/agent-catalog'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { NewWorkspaceComposerPeerSection } from './NewWorkspaceComposerPeerSection'
import { NewWorkspaceComposerMentorSection } from './NewWorkspaceComposerMentorSection'

type NewWorkspaceComposerLaunchModeSectionProps = {
  launchMode: NewWorkspaceLaunchMode
  onLaunchModeChange: (next: NewWorkspaceLaunchMode) => void
  /** The field's raw text, not a number: clearing it must stay compatible with an invalid gate. */
  maxWorkers: string
  onMaxWorkersChange: (next: string) => void
  /** Label of the agent the Coordinator would run as; null when none is picked yet. */
  coordinatorAgentLabel: string | null
  /** Short, non-sensitive label of what the run starts from (e.g. `#123`); null when unlinked. */
  taskSourceLabel: string | null
  /**
   * The exact authorization text the brief will carry. Resolved from settings by the same
   * function the launch uses, so the confirm surface cannot drift from what is sent.
   */
  launchTermsSummary?: string | null
  /**
   * Peer mode state. Absent means the caller has not wired Peer launches, so the segment is offered
   * but its block says so instead of pretending to be a launch surface.
   */
  peer?: PeerComposeHook
  /**
   * Mentored mode: the Mentor picker value and its handlers. `mentorAgents` is
   * the same filtered catalog the Worker picker shows; absent means the surface
   * did not wire Mentored launches, so the mode shows the "not wired" line.
   */
  mentorAgent?: TuiAgent | null
  onMentorAgentChange?: (agent: TuiAgent | null) => void
  onRecommendedMentorSelect?: (agent: TuiAgent, profile: string) => void
  mentorLayout?: MentoredLaunchLayout
  onMentorLayoutChange?: (layout: MentoredLaunchLayout) => void
  mentorAgents?: AgentCatalogEntry[]
}

const SEGMENT_CLASS =
  'flex h-7 flex-1 items-center justify-center gap-1.5 rounded-[5px] text-[12.5px] transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'

/**
 * The composer's start-mode choice: one agent (today's behaviour) or a Swarm
 * Coordinator that dispatches its own Workers.
 *
 * Deliberately only two fields — the mode and one concurrency cap. The
 * Coordinator is configured by its prompt plus a private policy file, and it
 * asks for whatever the prompt leaves out, so a form that mirrored its
 * parameters would import a compatibility mapping that does not exist. Nothing
 * here is persisted as a global preference: each workspace states its mode.
 */
export function NewWorkspaceComposerLaunchModeSection({
  launchMode,
  onLaunchModeChange,
  maxWorkers,
  onMaxWorkersChange,
  coordinatorAgentLabel,
  taskSourceLabel,
  launchTermsSummary = null,
  peer,
  mentorAgent = null,
  onMentorAgentChange,
  onRecommendedMentorSelect,
  mentorLayout = 'split',
  onMentorLayoutChange,
  mentorAgents
}: NewWorkspaceComposerLaunchModeSectionProps): React.JSX.Element {
  const labelId = React.useId()
  const maxWorkersInputId = React.useId()
  const parsedMaxWorkers = parseSwarmMaxWorkers(maxWorkers)
  const showsMaxWorkersError = maxWorkers.trim().length > 0 && parsedMaxWorkers === null
  const segments: { mode: NewWorkspaceLaunchMode; label: string; glyph: string }[] = [
    {
      mode: 'single',
      glyph: '◇',
      label: translate('auto.components.new.workspace.launch.mode.single', 'Single agent')
    },
    {
      mode: 'swarm',
      glyph: '◈',
      label: translate('auto.components.new.workspace.launch.mode.swarm', 'Swarm Coordinator')
    },
    {
      mode: 'peer',
      glyph: '◎',
      label: translate('auto.components.new.workspace.launch.mode.peer', 'Peer Swarm')
    },
    {
      mode: 'mentored',
      glyph: '◐',
      label: translate('auto.components.new.workspace.launch.mode.mentored', 'Mentored')
    }
  ]

  return (
    <div className="min-w-0 space-y-1" data-new-workspace-launch-mode={launchMode}>
      <span id={labelId} className="text-xs font-medium text-muted-foreground">
        {translate('auto.components.new.workspace.launch.mode.label', 'Start with')}
      </span>
      <div
        role="group"
        aria-labelledby={labelId}
        className="flex gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
      >
        {segments.map((segment) => (
          <button
            key={segment.mode}
            type="button"
            aria-pressed={launchMode === segment.mode}
            onClick={() => onLaunchModeChange(segment.mode)}
            className={cn(
              SEGMENT_CLASS,
              launchMode === segment.mode
                ? // Why solid: on a 28px segment a tinted fill reads as a hover state, and this
                  // choice changes what the workspace starts with.
                  'bg-primary font-medium text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <span aria-hidden="true" className="text-[11px] opacity-85">
              {segment.glyph}
            </span>
            {segment.label}
          </button>
        ))}
      </div>
      {launchMode === 'peer' ? (
        peer ? (
          <NewWorkspaceComposerPeerSection
            peer={peer}
            peersMax={peer.profile ? peer.profile.peers.max : null}
          />
        ) : (
          <p className="pt-2.5 text-xs text-muted-foreground">
            {translate(
              'auto.components.new.workspace.launch.mode.peerUnwired',
              'Peer launch is not wired on this surface.'
            )}
          </p>
        )
      ) : null}
      {launchMode === 'mentored' ? (
        onMentorAgentChange && mentorAgents ? (
          <NewWorkspaceComposerMentorSection
            mentorAgent={mentorAgent}
            onMentorAgentChange={onMentorAgentChange}
            {...(onRecommendedMentorSelect ? { onRecommendedMentorSelect } : {})}
            layout={mentorLayout}
            onLayoutChange={onMentorLayoutChange ?? (() => {})}
            agents={mentorAgents}
            workerAgentLabel={coordinatorAgentLabel}
            taskSourceLabel={taskSourceLabel}
          />
        ) : (
          <p className="pt-2.5 text-xs text-muted-foreground">
            {translate(
              'auto.components.new.workspace.launch.mode.mentoredUnwired',
              'Mentored launch is not wired on this surface.'
            )}
          </p>
        )
      ) : null}
      {launchMode === 'swarm' ? (
        <div className="space-y-2 pt-2.5">
          <div className="flex items-baseline gap-2">
            <label htmlFor={maxWorkersInputId} className="text-xs text-muted-foreground">
              {translate(
                'auto.components.new.workspace.NewWorkspaceComposerLaunchModeSection.a430a76081',
                'max_workers'
              )}
            </label>
            <input
              id={maxWorkersInputId}
              value={maxWorkers}
              onChange={(event) => onMaxWorkersChange(event.target.value)}
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={showsMaxWorkersError}
              aria-label={translate(
                'auto.components.new.workspace.launch.mode.maxWorkers',
                'max_workers'
              )}
              className={cn(
                'h-7 w-16 rounded-md border border-input bg-input/30 px-2 text-right text-[13px] tabular-nums outline-none',
                'focus:border-ring focus:ring-[3px] focus:ring-ring/50',
                showsMaxWorkersError && 'border-destructive'
              )}
            />
            <span className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-muted-foreground">
              {translate(
                'auto.components.new.workspace.launch.mode.summary',
                'Coordinator = {{value0}} · Workers ≤ {{value1}} · Task source = {{value2}}',
                {
                  value0:
                    coordinatorAgentLabel ??
                    translate('auto.components.new.workspace.launch.mode.noAgent', 'no agent'),
                  value1: parsedMaxWorkers === null ? '—' : String(parsedMaxWorkers),
                  value2:
                    taskSourceLabel ??
                    translate(
                      'auto.components.new.workspace.launch.mode.noTaskSource',
                      'not linked'
                    )
                }
              )}
            </span>
          </div>
          {showsMaxWorkersError ? (
            <p className="text-xs text-destructive">
              {translate(
                'auto.components.new.workspace.launch.mode.maxWorkersInvalid',
                'Enter a whole number from 1 to 1000.'
              )}
            </p>
          ) : null}
          {coordinatorAgentLabel === null ? (
            <p className="text-xs text-destructive">
              {translate(
                'auto.components.new.workspace.NewWorkspaceComposerLaunchModeSection.13b4ab780a',
                'Pick an agent to run the Coordinator.'
              )}
            </p>
          ) : null}
          <p className="text-xs leading-relaxed text-muted-foreground/80">
            {translate(
              'auto.components.new.workspace.launch.mode.hint',
              'Launch terms saved in Settings are treated as given. Anything they do not cover is not authorized: the Coordinator skips it, records it as blocked and continues instead of asking you item by item. With no terms yet it asks before starting; with no link it asks for the goal first.'
            )}
          </p>
          {launchTermsSummary ? (
            <div className="space-y-1" data-new-workspace-launch-terms-summary="">
              <p className="text-xs font-medium text-muted-foreground">
                {translate(
                  'auto.components.new.workspace.launch.mode.termsSummaryTitle',
                  'Authorization this launch carries'
                )}
              </p>
              <pre className="max-h-32 overflow-auto scrollbar-sleek whitespace-pre-wrap rounded-md border border-border/60 bg-muted/30 p-2 text-[11.5px] leading-relaxed">
                {launchTermsSummary}
              </pre>
              <p className="text-xs text-muted-foreground/80">
                {translate(
                  'auto.components.new.workspace.launch.mode.termsSummaryHint',
                  'Sent in the first prompt only. Edit it in Settings → Orchestration; a change never reaches a session that already started.'
                )}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
