/** Agents with an explicit auto-evolve launch-arg spec (issue #324). Anything
 *  outside this list has no verifiable unattended launch path —
 *  `autoEvolveLaunchAgentArgs` returns null and the launch gate keeps the
 *  candidate `launch_path_unverified`. Shared with the renderer so the
 *  reviewer selectors offer exactly this set (#345). */
export const AUTO_EVOLVE_LAUNCH_SPEC_AGENTS = [
  'codex',
  'devin',
  'pi',
  'codebuddy',
  'antigravity',
  'trae'
] as const

const LAUNCH_SPEC_AGENT_SET: ReadonlySet<string> = new Set(AUTO_EVOLVE_LAUNCH_SPEC_AGENTS)

/** Unregistered agents return false — they can never produce verifiable
 *  launch args and stay fail-closed. */
export function hasAutoEvolveLaunchSpec(agent: string): boolean {
  return LAUNCH_SPEC_AGENT_SET.has(agent)
}
