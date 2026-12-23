/**
 * The one provider register: display order, labels, and the read-only local detection that
 * lets the overview recommend a source the user actually uses (issue #211 P1).
 *
 * Why a register instead of five hard-coded lists: the overview, the detail pages and the
 * workbench must agree on which sources exist and in what order. Adding a provider is meant
 * to be one entry here plus its own `src/main/<provider>-usage/` directory; nothing in this
 * file knows how a provider scans.
 *
 * **Not** in the register: `plugin:*`, which the contract's id union carries but
 * which has no scanner yet. The `UsageProviderId` union therefore includes more ids than the
 * register; the register — not the union — decides what supports scanning.
 *
 * **Antigravity:** `antigravity` sits directly after `pi`, as design README §P1 asks ("先接 pi，
 * 再接 Antigravity"). It is a real entry — id in `UsageProviderId`, a detector that only looks at
 * the CLI's data root, and its scanner in `src/main/antigravity-usage/`. Nothing in this file
 * knows how a provider scans.
 */
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { UsageProviderDetection } from '../../shared/pi-usage-types'
import { getSystemCodexHomePath, resolveOrcaManagedCodexHomePath } from '../codex/codex-home-paths'
import { resolveMuseSessionsDir } from '../../shared/muse-session-log'
import { listOpenCodeDatabases } from '../opencode-usage/opencode-database-discovery'
import { resolvePiSessionsRootDirs } from '../pi-usage/pi-session-discovery'
import { resolveAntigravityConversationsDir } from '../antigravity-usage/antigravity-conversation-db'
import { resolveDevinUsageRoots } from '../devin-usage/devin-usage-paths'
import { resolveCodebuddyProjectsDir } from '../codebuddy-usage/codebuddy-session-discovery'
import { resolveTraeSessionsDir } from '../trae-usage/trae-session-discovery'
import { isMissingPathError } from './usage-file-errors'
import type { UsageProviderId } from './usage-provider-contract'

/** Bounds the probe so detection stays cheap on a machine with a huge history. */
const MAX_PROBED_ENTRIES = 500

export type UsageProviderDescriptor = {
  /** Must stay in sync with `UsageProviderId`; the register test pins both directions. */
  id: UsageProviderId
  label: string
  /** False for a provider the catalog lists but cannot scan (none today). */
  supportsScan: boolean
  /**
   * The IPC/store channel this provider's handlers and its catalog scan state read
   * (`claudeUsage`, `piUsage`, …). Carried here so the handler layer derives its provider →
   * scan-state mapping from the register instead of keeping a second table.
   */
  channelPrefix: string
  /** Read-only, no subprocess, no CLI invocation: roots and file names only. */
  detect: () => Promise<UsageProviderDetection>
}

/**
 * `truncated` is its own answer on purpose: running out of probe budget means "I stopped
 * looking", which is not the same fact as "I looked and there was nothing" (see
 * `probeSessionRoots`). Folding the two together made a big history tree report `not_detected`.
 */
type ProbeOutcome = 'found' | 'searched' | 'missing' | 'truncated'

async function probeDirectory(
  dirPath: string,
  depth: number,
  budget: { remaining: number },
  matches: (fileName: string) => boolean
): Promise<ProbeOutcome> {
  if (budget.remaining <= 0) {
    return 'truncated'
  }
  budget.remaining--
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) {
      return 'missing'
    }
    throw error
  }
  for (const entry of entries) {
    if (entry.isFile() && matches(entry.name)) {
      return 'found'
    }
  }
  let truncated = false
  for (const entry of entries) {
    if (entry.isDirectory() && depth > 1) {
      const nested = await probeDirectory(join(dirPath, entry.name), depth - 1, budget, matches)
      if (nested === 'found') {
        return 'found'
      }
      truncated ||= nested === 'truncated'
    }
  }
  // A `found` anywhere above wins over a truncated sibling: one reachable log file is proof the
  // CLI is installed, and no budget shortfall can take that back.
  return truncated ? 'truncated' : 'searched'
}

export type ProbeOptions = {
  /** Directory levels to enter, counting the root as 1. */
  maxDepth?: number
  fileNamePattern?: RegExp
}

/**
 * `detected` when at least one matching log file is reachable, `not_detected` only when every
 * root was read and held no candidate, and `unknown` when a root could not be read (permissions,
 * I/O) **or the probe budget ran out before the tree was exhausted** — "we could not look" must
 * never be reported as "you do not use it". The budget is a cost guard, not evidence of absence.
 */
export async function probeSessionRoots(
  roots: readonly string[],
  options: ProbeOptions = {}
): Promise<UsageProviderDetection> {
  const matches = (fileName: string): boolean =>
    (options.fileNamePattern ?? /\.jsonl$/).test(fileName)
  const budget = { remaining: MAX_PROBED_ENTRIES }
  let unreadable = false
  for (const root of roots) {
    try {
      const outcome = await probeDirectory(root, options.maxDepth ?? 3, budget, matches)
      if (outcome === 'found') {
        return 'detected'
      }
      if (outcome === 'truncated') {
        unreadable = true
      }
    } catch {
      unreadable = true
    }
  }
  return unreadable ? 'unknown' : 'not_detected'
}

/**
 * Codex's session roots, without the discovery module's side effect: that one resolves the
 * managed mirror with a `mkdirSync` (materializing a home the user may not use) and also
 * enumerates per-account homes. Detection must stay read-only, so it probes the real home
 * plus the mirror's *path*.
 */
function codexSessionRoots(): string[] {
  return [
    join(getSystemCodexHomePath(), 'sessions'),
    join(resolveOrcaManagedCodexHomePath(), 'sessions')
  ]
}

/**
 * Claude's two transcript roots, mirrored from `claude-usage/transcript-file-discovery.ts`
 * (they are module-private there and that file's lister walks every transcript, which is not
 * a cheap probe). Keep the pair in sync if Claude's layout changes.
 */
function claudeTranscriptRoots(): string[] {
  return [join(homedir(), '.claude', 'projects'), join(homedir(), '.claude', 'transcripts')]
}

async function detectOpenCode(): Promise<UsageProviderDetection> {
  let unreadable = false
  try {
    const databases = await listOpenCodeDatabases(() => {
      unreadable = true
    })
    if (databases.length > 0) {
      return 'detected'
    }
  } catch {
    unreadable = true
  }
  return unreadable ? 'unknown' : 'not_detected'
}

/**
 * `agy` keeps one SQLite database per conversation under `<data root>/conversations`.
 * Detection asks only whether that directory holds one — same read-only probe as the others:
 * no CLI invocation and no database opened, because a locked or half-written database would
 * turn "does this user use agy?" into an I/O question.
 */
function detectAntigravity(): Promise<UsageProviderDetection> {
  return probeSessionRoots([resolveAntigravityConversationsDir()], {
    maxDepth: 1,
    fileNamePattern: /\.db$/
  })
}

/** Display order. Sorted detection results are the caller's business, not this list's. */
export const USAGE_PROVIDER_REGISTRY = [
  {
    id: 'claude',
    label: 'Claude Code',
    supportsScan: true,
    channelPrefix: 'claudeUsage',
    detect: () => probeSessionRoots(claudeTranscriptRoots(), { maxDepth: 2 })
  },
  {
    id: 'codex',
    label: 'Codex',
    supportsScan: true,
    channelPrefix: 'codexUsage',
    // sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl
    detect: () => probeSessionRoots(codexSessionRoots(), { maxDepth: 4 })
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    supportsScan: true,
    channelPrefix: 'openCodeUsage',
    detect: detectOpenCode
  },
  {
    id: 'muse',
    label: 'Muse',
    supportsScan: true,
    channelPrefix: 'museUsage',
    // <root>/<yyyy>/<mm>/<dd>/<session>/session.jsonl
    detect: () => probeSessionRoots([resolveMuseSessionsDir()], { maxDepth: 5 })
  },
  {
    id: 'pi',
    label: 'pi',
    supportsScan: true,
    channelPrefix: 'piUsage',
    // <agent-dir>/sessions/<encoded-cwd>/<timestamp>_<sessionId>.jsonl
    detect: () => probeSessionRoots(resolvePiSessionsRootDirs(), { maxDepth: 2 })
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    supportsScan: true,
    channelPrefix: 'antigravityUsage',
    // <data root>/conversations/<conversationId>.db
    detect: detectAntigravity
  },
  {
    id: 'devin',
    label: 'Devin',
    supportsScan: true,
    channelPrefix: 'devinUsage',
    // <cli root>/transcripts/*.json and <cli root>/agent_logs/*.json (ATIF)
    detect: () =>
      probeSessionRoots(resolveDevinUsageRoots().transcriptDirs, {
        maxDepth: 1,
        fileNamePattern: /\.json$/
      })
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    supportsScan: true,
    channelPrefix: 'codebuddyUsage',
    // ~/.codebuddy/projects/<encoded-cwd>/<session-id>.jsonl (+ <session>/subagents/)
    detect: () =>
      probeSessionRoots([resolveCodebuddyProjectsDir()], {
        maxDepth: 3,
        fileNamePattern: /\.jsonl$/
      })
  },
  {
    id: 'trae',
    label: 'Trae',
    supportsScan: true,
    channelPrefix: 'traeUsage',
    // ~/.trae/cli/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl
    detect: () => probeSessionRoots([resolveTraeSessionsDir()], { maxDepth: 4 })
  }
] as const satisfies readonly UsageProviderDescriptor[]

/**
 * The channel names are read back out of the register, so this union can never drift from the
 * entries above. The handler layer types its store inventory with it.
 */
export type UsageProviderChannelPrefix = (typeof USAGE_PROVIDER_REGISTRY)[number]['channelPrefix']

export function getUsageProviderIds(): UsageProviderId[] {
  return USAGE_PROVIDER_REGISTRY.map((provider) => provider.id)
}

/** Every registered provider's detection result, in register order. */
export async function detectUsageProviders(): Promise<
  { id: UsageProviderId; detection: UsageProviderDetection }[]
> {
  return Promise.all(
    USAGE_PROVIDER_REGISTRY.map(async (provider) => ({
      id: provider.id,
      detection: await provider.detect()
    }))
  )
}
