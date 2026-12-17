import { agentCustomModelLaunchId } from '../../shared/agent-custom-models-config'
import { YOLO_TUI_AGENT_ARGS } from '../../shared/tui-agent-permissions'

// `startupAgentArgs` REPLACES the configured default args for the launch — it
// does not merge — so an unattended auto-evolve launch would silently drop the
// bypass flags its default launch carries (issue #307: `devin --model …` ran
// with no `--permission-mode bypass --respect-workspace-trust false` and sat on
// approval prompts). Each spec'd agent restates the flags its yolo default
// ships. Codex and pi are absent on purpose: codex's pinned contract predates
// this and its profiles carry the posture, and pi has no yolo args to keep.
const AUTO_EVOLVE_UNATTENDED_ARGS: Partial<Record<string, string>> = {
  devin: YOLO_TUI_AGENT_ARGS.devin,
  codebuddy: YOLO_TUI_AGENT_ARGS.codebuddy,
  antigravity: YOLO_TUI_AGENT_ARGS.antigravity
}

export type AutoEvolveLaunchCandidate = {
  profile: string
  modelId: string
}

/** Explicit `--` args appended to the agent launch for an auto-evolve
 *  candidate, or null when the agent has no verifiable explicit launch. */
export function autoEvolveLaunchAgentArgs(
  agent: string,
  candidate: AutoEvolveLaunchCandidate
): string | null {
  let args: string
  switch (agent) {
    case 'codex':
      // Only the reserved 'default' marker means a bare launch. A named profile
      // keeps its --profile flag even when its name equals its model, because
      // the profile's own config can still differ from the bare default.
      args =
        candidate.profile === 'default'
          ? `--model ${candidate.modelId}`
          : `--profile ${candidate.profile} --model ${candidate.modelId}`
      break
    case 'devin':
      // modelId is the resolved variant UID; devin --model accepts it directly,
      // bypassing family→variant resolution so the launched model is pinned.
      args = `--model ${candidate.modelId}`
      break
    case 'pi':
      // profile is the `provider/model` selector pi --model expects; a
      // 'default' row carries the selector in modelId instead.
      args = `--model ${candidate.profile === 'default' ? candidate.modelId : candidate.profile}`
      break
    case 'codebuddy':
      // models.json entries launch as `custom-local:<id>` (see
      // agentCustomModelLaunchId); the observed hook/session model is the raw id.
      args = `--model ${agentCustomModelLaunchId('codebuddy', candidate.modelId)}`
      break
    case 'antigravity':
      // agy --model takes the catalog slug; the identity reader guarantees
      // modelId is one before this arg is ever built.
      args = `--model ${candidate.modelId}`
      break
    default:
      return null
  }
  const unattended = AUTO_EVOLVE_UNATTENDED_ARGS[agent]
  return unattended ? `${unattended} ${args}` : args
}
