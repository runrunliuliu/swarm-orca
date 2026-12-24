import type { EventProps } from '../../../shared/telemetry-events'
import type { MentoredPairRecord } from './mentor-pair-state'
import { track, tuiAgentToAgentKind } from './telemetry'

type Lifecycle = EventProps<'mentored_pair_lifecycle'>
export type MentoredPairAction = Lifecycle['action']

export function trackMentoredPair(
  pair: Pick<MentoredPairRecord, 'workerAgent' | 'mentorAgent' | 'layout'>,
  action: MentoredPairAction,
  status: Lifecycle['status'],
  failure?: Lifecycle['failure']
): void {
  track('mentored_pair_lifecycle', {
    action,
    status,
    layout: pair.layout,
    worker_agent_kind: tuiAgentToAgentKind(pair.workerAgent),
    mentor_agent_kind: tuiAgentToAgentKind(pair.mentorAgent),
    ...(failure ? { failure } : {})
  })
}
