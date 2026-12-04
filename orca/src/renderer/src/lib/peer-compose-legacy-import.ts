import type {
  PeerComposeDraftBody,
  PeerComposeGap,
  PeerComposeOptionsResult,
  PeerComposePreset
} from '../../../shared/peer-compose'
import type { PeerLaunchProfile } from '../../../shared/peer-trial-launch-profile'

/**
 * Explicit legacy import for `peer-trial-launch-profile-v1` documents (issue #168, design §7.1).
 *
 * The old document mixed one task with host configuration. Importing it is a **user action** that
 * produces a *draft*, and only the parts that are task intent become draft fields:
 *
 * - task text, population shape, the per-Worker allowance and the submission limit carry over;
 * - the repo is accepted only if the host policy already approves that path — an old absolute path
 *   never becomes host configuration;
 * - the base ref carries over as a ref, and the host resolves the commit again; the old
 *   `baseSha`/`scaffoldSha` are *not* copied, because the host owns those now;
 * - grant records, the working directory, the archive directory and the absolute deadline are not
 *   silently adopted: the first two are host facts, and a past deadline stays visible as a gap
 *   instead of being moved forward for the user;
 * - every dropped or suspicious field is reported as a note, and an unresolvable one is a gap, so an
 *   import can never look like "everything came across".
 */
export type LegacyImportResult =
  | { ok: true; draft: PeerComposeDraftBody; notes: string[] }
  | { ok: false; gaps: PeerComposeGap[]; notes: string[] }

export function draftFromLegacyLaunchProfile(args: {
  profile: PeerLaunchProfile
  policy: NonNullable<PeerComposeOptionsResult['policy']>
  now?: number
}): LegacyImportResult {
  const now = args.now ?? Date.now()
  const gaps: PeerComposeGap[] = []
  const notes: string[] = []

  const preset = args.policy.presets[0] ?? null
  if (!preset) {
    gaps.push({
      code: 'preset_unknown',
      field: 'presetId',
      message:
        'This host offers no Peer preset, so there is no approved population shape to import into.'
    })
  } else if (args.policy.presets.length > 1) {
    notes.push(
      `The host offers ${args.policy.presets.length} presets; "${preset.presetId}" was used for the import. Pick another one before reviewing if that is not the intended one.`
    )
  }

  // A policy may now omit `repoPath` (issue #188): the host derives it at review time, so an old
  // document's absolute path cannot be matched against it here. Matching stays a convenience on a
  // path the policy actually names; the draft always carries `repoId`.
  const repo = args.policy.repos.find(
    (entry) => entry.repoPath !== null && entry.repoPath === args.profile.plan.baseline.repo
  )
  if (!repo) {
    const pathless = args.policy.repos.some((entry) => entry.repoPath === null)
    if (pathless) {
      notes.push(
        'This host does not record repo paths in its policy: it derives them from its own repo registry at review time, so the imported document\'s path could not be matched. Pick the approved repo instead.'
      )
    }
    gaps.push({
      code: 'repo_not_allowed',
      field: 'repoId',
      message: `The host policy does not approve ${args.profile.plan.baseline.repo}. An old document's absolute path is not promoted into host configuration; have the host approve the repo, or pick an approved one.`
    })
  }
  if (repo && !repo.scaffoldConfigured) {
    notes.push(
      'The host has no approved scaffold commit for this repo, so a review will block until it does. The old document\'s scaffoldSha was not reused.'
    )
  }

  const deadlineMs = Date.parse(args.profile.plan.limits.trialDeadlineAt)
  if (!Number.isFinite(deadlineMs)) {
    gaps.push({
      code: 'deadline_invalid',
      field: 'deadlineAt',
      message: 'The imported document has no absolute deadline with an explicit offset.'
    })
  } else if (deadlineMs <= now) {
    notes.push(
      `The imported deadline (${args.profile.plan.limits.trialDeadlineAt}) has passed. It is kept as-is, so the review blocks; choose a new deadline rather than letting the import move it.`
    )
  }

  notes.push(
    'Grants, the working directory and the archive directory were not imported: the host resolves them for this task, and the old pinned files are not reused as this task\'s approval.'
  )
  notes.push(
    'The base commit and scaffold are resolved on the host at review time. The old baseSha/scaffoldSha were only what one previous document believed.'
  )

  if (!preset || !repo) {
    return { ok: false, gaps, notes }
  }

  const peers = Math.max(1, Math.min(args.profile.peers.max, preset.peers.max))
  const boardEnabled = args.profile.peers.teamGrantRef !== null
  const maxWorkers = boardEnabled ? peers : Math.min(peers, preset.peers.max)
  const durationMinutes = Math.max(
    1,
    Math.min(
      preset.durationMinutes.max,
      Math.round(args.profile.plan.defaultWorkerDurationMs / 60_000)
    )
  )
  const budgetMaxSubmissions = Math.max(
    1,
    Math.min(preset.budget.maxSubmissions, args.profile.plan.budget.maxSubmissions)
  )

  return {
    ok: true,
    draft: {
      presetId: preset.presetId,
      repoId: repo.repoId,
      baseRef: args.profile.plan.baseline.baseSha,
      prompt: args.profile.plan.task.prompt,
      boardEnabled,
      peers,
      maxWorkers,
      durationMinutes,
      deadlineAt: new Date(deadlineMs).toISOString(),
      budgetMaxSubmissions,
      taskRecordId: null
    },
    notes
  }
}

/** What the import changed relative to the document, shown before the draft is saved. */
export function describeLegacyImport(args: {
  profile: PeerLaunchProfile
  draft: PeerComposeDraftBody
}): string[] {
  const lines: string[] = []
  lines.push(`Task text: ${args.draft.prompt.length} characters (prompt hash recomputed on the host).`)
  lines.push(
    `Population: ${args.draft.peers} peer(s), Board ${args.draft.boardEnabled ? 'ON' : 'OFF'}, max_workers ${args.draft.maxWorkers}.`
  )
  lines.push(`Base ref: ${args.draft.baseRef} (the host fixes the full commit).`)
  lines.push(
    `Deadline kept: ${args.draft.deadlineAt}; per-Worker ${args.draft.durationMinutes} minute(s).`
  )
  lines.push(`Submission limit: ${args.draft.budgetMaxSubmissions}.`)
  return lines
}

/** Kept for callers that want to explain which preset was assumed. */
export function presetLabel(preset: PeerComposePreset): string {
  return `${preset.label} (${preset.presetId})`
}
