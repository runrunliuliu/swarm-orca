import type { GlobalSettings } from '../../../../shared/global-settings-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import {
  isTuiAgentEnabled,
  pickTuiAgent
} from '../../../../shared/tui-agent-selection'

export type BotLaunchTarget =
  | { kind: 'agent'; agent: TuiAgent }
  | { kind: 'shell' }

export function resolveBotLaunchTarget(args: {
  defaultTuiAgent?: GlobalSettings['defaultTuiAgent'] | null
  detectedAgents?: readonly TuiAgent[] | null
  disabledTuiAgents?: Iterable<unknown> | null
}): BotLaunchTarget {
  const preferred = args.defaultTuiAgent
  if (preferred && preferred !== 'blank' && isTuiAgent(preferred)) {
    if (isTuiAgentEnabled(preferred, args.disabledTuiAgents)) {
      return { kind: 'agent', agent: preferred }
    }
  }
  const detected = (args.detectedAgents ?? []).filter(isTuiAgent)
  const picked = pickTuiAgent(null, detected, args.disabledTuiAgents)
  if (picked) {
    return { kind: 'agent', agent: picked }
  }
  return { kind: 'shell' }
}
