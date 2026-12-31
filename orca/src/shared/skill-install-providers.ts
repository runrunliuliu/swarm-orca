/**
 * Agents Orca can place an installed skill for.
 *
 * `null` segments mean the agent reads the canonical `.agents/skills` root at
 * that scope, so it needs no placement of its own. Ids match the detection ids
 * in `tui-agent-config.ts` so a detected agent maps straight to a destination.
 */
export type SkillInstallProviderId =
  | 'codex'
  | 'claude'
  | 'cursor'
  | 'gemini'
  | 'droid'
  | 'continue'
  | 'trae'
  | 'grok'
  | 'aug'
  | 'muse'
  | 'zcode'
  | 'opencode'
  | 'pi'
  | 'omp'
  | 'prime-agent'
  | 'antigravity'
  | 'qoder'
  | 'codebuddy'
  | 'copilot'
  | 'amp'

export type SkillInstallProviderDefinition = {
  id: SkillInstallProviderId
  displayName: string
  globalSegments: readonly string[] | null
  workspaceSegments: readonly string[] | null
}

export const SKILL_INSTALL_PROVIDERS: readonly SkillInstallProviderDefinition[] = [
  // Why: Codex reads the canonical .agents/skills root at both scopes.
  {
    id: 'codex',
    displayName: 'Codex',
    globalSegments: null,
    workspaceSegments: null
  },
  {
    id: 'claude',
    displayName: 'Claude Code',
    globalSegments: ['.claude', 'skills'],
    workspaceSegments: ['.claude', 'skills']
  },
  // Why: Cursor and Gemini read the canonical root inside a project but keep
  // their own home directory, so they only need a placement at global scope.
  {
    id: 'cursor',
    displayName: 'Cursor',
    globalSegments: ['.cursor', 'skills'],
    workspaceSegments: null
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    globalSegments: ['.gemini', 'skills'],
    workspaceSegments: null
  },
  {
    id: 'droid',
    displayName: 'Droid',
    globalSegments: ['.factory', 'skills'],
    workspaceSegments: ['.factory', 'skills']
  },
  {
    id: 'continue',
    displayName: 'Continue',
    globalSegments: ['.continue', 'skills'],
    workspaceSegments: ['.continue', 'skills']
  },
  {
    id: 'trae',
    displayName: 'Trae',
    globalSegments: ['.trae', 'skills'],
    workspaceSegments: ['.trae', 'skills']
  },
  {
    id: 'grok',
    displayName: 'Grok',
    globalSegments: ['.grok', 'skills'],
    workspaceSegments: ['.grok', 'skills']
  },
  {
    id: 'aug',
    displayName: 'Augment',
    globalSegments: ['.augment', 'skills'],
    workspaceSegments: ['.augment', 'skills']
  },
  // Why: Muse reads the canonical .agents/skills root at both scopes.
  {
    id: 'muse',
    displayName: 'Muse',
    globalSegments: null,
    workspaceSegments: null
  },
  // Why: ZCode loads user skills from `~/.zcode/skills`; project skills come from the
  // canonical `.agents/skills` root the shared repo source already covers.
  {
    id: 'zcode',
    displayName: 'ZCode',
    globalSegments: ['.zcode', 'skills'],
    workspaceSegments: null
  },
  // Why: OpenCode keeps global skills under the XDG config root and reads the
  // canonical `.agents/skills` root inside a project.
  {
    id: 'opencode',
    displayName: 'OpenCode',
    globalSegments: ['.config', 'opencode', 'skills'],
    workspaceSegments: null
  },
  // Why: the Pi family keeps skills under `<agent-dir>/skills` and reads the
  // canonical `.agents/skills` root in projects.
  {
    id: 'pi',
    displayName: 'Pi',
    globalSegments: ['.pi', 'agent', 'skills'],
    workspaceSegments: null
  },
  {
    id: 'omp',
    displayName: 'OMP',
    globalSegments: ['.omp', 'agent', 'skills'],
    workspaceSegments: null
  },
  {
    id: 'prime-agent',
    displayName: 'Prime Agent',
    globalSegments: ['.prime', 'agent', 'skills'],
    workspaceSegments: null
  },
  // Why: `~/.gemini/config/skills` is the only global root shared by the
  // Antigravity App, CLI and IDE; workspace skills are canonical `.agents/skills`.
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    globalSegments: ['.gemini', 'config', 'skills'],
    workspaceSegments: null
  },
  {
    id: 'qoder',
    displayName: 'Qoder',
    globalSegments: ['.qoder', 'skills'],
    workspaceSegments: ['.qoder', 'skills']
  },
  {
    id: 'codebuddy',
    displayName: 'CodeBuddy',
    globalSegments: ['.codebuddy', 'skills'],
    workspaceSegments: ['.codebuddy', 'skills']
  },
  // Why: Copilot reads `~/.copilot/skills` personally and `.agents/skills` in projects.
  {
    id: 'copilot',
    displayName: 'Copilot',
    globalSegments: ['.copilot', 'skills'],
    workspaceSegments: null
  },
  // Why: Amp reads the canonical `.agents/skills` root at both scopes.
  {
    id: 'amp',
    displayName: 'Amp',
    globalSegments: null,
    workspaceSegments: null
  }
]

const PROVIDERS_BY_ID = new Map(SKILL_INSTALL_PROVIDERS.map((provider) => [provider.id, provider]))

export function isSkillInstallProviderId(value: string): value is SkillInstallProviderId {
  return PROVIDERS_BY_ID.has(value as SkillInstallProviderId)
}

export function skillInstallProvider(
  id: SkillInstallProviderId
): SkillInstallProviderDefinition | undefined {
  return PROVIDERS_BY_ID.get(id)
}

/** Detected agents Orca can actually place skills for, in registry order. */
export function installableSkillProviders(
  detectedProviders: readonly string[]
): SkillInstallProviderDefinition[] {
  const detected = new Set(detectedProviders)
  return SKILL_INSTALL_PROVIDERS.filter((provider) => detected.has(provider.id))
}

/**
 * An explicit choice is authoritative, including agents the target may install
 * later. Removal passes no choice so it can clean every previously used root.
 */
export function selectedOrDetectedSkillProviders(
  detectedProviders: readonly string[],
  selectedProviders: readonly string[] | undefined
): readonly string[] {
  return selectedProviders ?? detectedProviders
}
