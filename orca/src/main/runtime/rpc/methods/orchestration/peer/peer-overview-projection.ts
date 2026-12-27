import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { PeerJournalLinesRead } from './peer-journal'
import {
  PEER_TRIAL_EVALUATION_FILE,
  PEER_TRIAL_MEMBERS_FILE,
  PEER_TRIAL_OVERVIEW_SCHEMA_VERSION,
  PEER_TRIAL_USAGE_COVERAGE,
  type PeerTrialActivityPage,
  type PeerTrialActivityRecord,
  type PeerTrialEvaluation,
  type PeerTrialMemberRow,
  type PeerTrialOverview,
  type PeerTrialOverviewGap
} from '../../../../../../shared/peer-trial'

/**
 * The Overview projection (D7/M5, design §3.5C): the Runner's two files plus its journal events.
 *
 * The bridge is a reader here. It validates the shape, adds the source and the gaps, and refuses to
 * compute a field the Runner did not write — a member with no dispatch is `null`, an absent
 * projection is a gap, and a missing usage counter stays `null` instead of becoming `0`.
 */

export type PeerOverviewSeams = { readFile: (path: string) => string }

const defaultSeams: PeerOverviewSeams = { readFile: (path) => readFileSync(path, 'utf8') }

const gapSchema = z.object({
  code: z.string().min(1),
  detail: z.string().nullish(),
  memberId: z.string().nullish()
})

const diffFileSchema = z.object({
  path: z.string(),
  insertions: z.number().nullable(),
  deletions: z.number().nullable()
})

const diffSchema = z.object({
  source: z.literal('git'),
  observedAt: z.string().nullish(),
  filesChanged: z.number(),
  trackedFiles: z.number(),
  untrackedFiles: z.number(),
  insertions: z.number(),
  deletions: z.number(),
  binaryFiles: z.number(),
  files: z.array(diffFileSchema),
  truncated: z.boolean()
})

const usageSchema = z.object({
  final: z.literal(false),
  coverage: z.enum(PEER_TRIAL_USAGE_COVERAGE),
  state: z.string().nullish(),
  tokens: z.number().int().nullish(),
  source: z.string(),
  observedAt: z.string().nullish(),
  gaps: z.array(z.string())
})

const launchSchema = z.object({
  requested: z.record(z.string(), z.unknown()),
  effective: z.record(z.string(), z.unknown()).nullish()
})

const memberSchema = z.object({
  memberId: z.string().min(1),
  group: z.string().min(1),
  order: z.number(),
  slotId: z.string().nullish(),
  runId: z.string().nullish(),
  dispatchId: z.string().nullish(),
  dispatchState: z.string().nullish(),
  launch: launchSchema.nullish(),
  controllerTerminal: z.string().nullish(),
  controllerPhase: z.string().nullish(),
  worktree: z.string().nullish(),
  worktreeSelector: z.string().nullish(),
  head: z.string().nullish(),
  diffSha256: z.string().nullish(),
  diff: diffSchema.nullish(),
  usage: usageSchema.nullish(),
  release: z.record(z.string(), z.unknown()).nullish(),
  gaps: z.array(gapSchema)
})

const membersDocumentSchema = z.object({
  schemaVersion: z.literal(PEER_TRIAL_OVERVIEW_SCHEMA_VERSION),
  kind: z.literal('peer_trial_members'),
  members: z.array(memberSchema),
  observedAt: z.string().nullish(),
  gaps: z.array(gapSchema)
})

const submissionSchema = z.object({
  submissionId: z.string().min(1),
  memberId: z.string().min(1),
  requestId: z.string().nullish(),
  state: z.string(),
  acceptedAt: z.string().nullish(),
  finishedAt: z.string().nullish(),
  outcome: z.string().nullish(),
  score: z.number().nullish(),
  reason: z.string().nullish(),
  candidateSha256: z.string().nullish(),
  eligible: z.boolean(),
  late: z.boolean()
})

const evaluationDocumentSchema = z.object({
  schemaVersion: z.literal(PEER_TRIAL_OVERVIEW_SCHEMA_VERSION),
  kind: z.literal('peer_trial_evaluation'),
  observedAt: z.string().nullish(),
  adapter: z
    .object({ adapter: z.string(), version: z.number(), configSha256: z.string() })
    .nullish(),
  rule: z.object({ direction: z.string(), tieBreak: z.array(z.string()) }).nullish(),
  submissions: z.array(submissionSchema),
  counts: z
    .object({ submissions: z.number(), finished: z.number(), eligible: z.number() })
    .nullish(),
  best: z
    .object({
      submissionId: z.string(),
      memberId: z.string(),
      score: z.number().nullable(),
      source: z.enum(['frozen_selection', 'declared_rule'])
    })
    .nullish(),
  perMember: z.array(
    z.object({
      memberId: z.string(),
      submissionId: z.string(),
      score: z.number().nullable(),
      acceptedAt: z.string().nullish(),
      finishedAt: z.string().nullish()
    })
  ),
  selection: z
    .object({
      frozen: z.boolean(),
      selectionHash: z.string().nullish(),
      frozenAt: z.string().nullish()
    })
    .nullish(),
  hidden: z.object({ recorded: z.boolean() }),
  gaps: z.array(gapSchema)
})

function readJson(
  stateDir: string | null,
  file: string,
  seams: Partial<PeerOverviewSeams>
): { value: unknown } | { gap: PeerTrialOverviewGap } {
  if (!stateDir) {
    return { gap: { code: 'overview_unavailable', detail: 'the launch recorded no state directory' } }
  }
  const path = join(stateDir, file)
  const readFile = seams.readFile ?? defaultSeams.readFile
  try {
    return { value: JSON.parse(readFile(path)) }
  } catch {
    return {
      gap: {
        code: 'overview_unavailable',
        detail: `no readable ${file} at ${path}; the projection is absent, not empty`
      }
    }
  }
}

function normalizeGaps(rows: { code: string; detail?: string | null; memberId?: string | null }[]) {
  return rows.map((row) => ({
    code: row.code,
    detail: row.detail ?? null,
    ...(row.memberId ? { memberId: row.memberId } : {})
  }))
}

function normalizeMember(row: z.infer<typeof memberSchema>): PeerTrialMemberRow {
  return {
    memberId: row.memberId,
    group: row.group,
    order: row.order,
    slotId: row.slotId ?? null,
    runId: row.runId ?? null,
    dispatchId: row.dispatchId ?? null,
    dispatchState: row.dispatchState ?? null,
    launch: row.launch
      ? { requested: row.launch.requested, effective: row.launch.effective ?? null }
      : null,
    controllerTerminal: row.controllerTerminal ?? null,
    controllerPhase: row.controllerPhase ?? null,
    worktree: row.worktree ?? null,
    worktreeSelector: row.worktreeSelector ?? null,
    head: row.head ?? null,
    diffSha256: row.diffSha256 ?? null,
    diff: row.diff
      ? {
          source: 'git',
          observedAt: row.diff.observedAt ?? null,
          filesChanged: row.diff.filesChanged,
          trackedFiles: row.diff.trackedFiles,
          untrackedFiles: row.diff.untrackedFiles,
          insertions: row.diff.insertions,
          deletions: row.diff.deletions,
          binaryFiles: row.diff.binaryFiles,
          files: row.diff.files,
          truncated: row.diff.truncated
        }
      : null,
    usage: row.usage
      ? {
          final: false,
          coverage: row.usage.coverage,
          state: row.usage.state ?? null,
          tokens: row.usage.tokens ?? null,
          source: row.usage.source,
          observedAt: row.usage.observedAt ?? null,
          gaps: row.usage.gaps
        }
      : null,
    release: row.release ?? null,
    gaps: normalizeGaps(row.gaps)
  }
}

export type PeerMembersRead = {
  members: PeerTrialMemberRow[] | null
  observedAt: string | null
  gaps: PeerTrialOverviewGap[]
}

export function readPeerMembers(
  stateDir: string | null,
  seams: Partial<PeerOverviewSeams> = {}
): PeerMembersRead {
  const read = readJson(stateDir, PEER_TRIAL_MEMBERS_FILE, seams)
  if ('gap' in read) {
    return { members: null, observedAt: null, gaps: [read.gap] }
  }
  const parsed = membersDocumentSchema.safeParse(read.value)
  if (!parsed.success) {
    return {
      members: null,
      observedAt: null,
      gaps: [
        {
          code: 'overview_unreadable',
          detail: `${PEER_TRIAL_MEMBERS_FILE} is not a ${PEER_TRIAL_OVERVIEW_SCHEMA_VERSION} members projection`
        }
      ]
    }
  }
  return {
    members: parsed.data.members.map(normalizeMember),
    observedAt: parsed.data.observedAt ?? null,
    gaps: normalizeGaps(parsed.data.gaps)
  }
}

/**
 * The evaluator section is present only when the recorded plan declares one. A configured evaluator
 * whose projection is not on disk is `source: 'absent'` with a gap — the UI hides numbers it does
 * not have instead of plotting an empty series as `0`.
 */
export function readPeerEvaluation(
  stateDir: string | null,
  options: { configured: boolean; seams?: Partial<PeerOverviewSeams> }
): PeerTrialEvaluation {
  const { configured, seams = {} } = options
  const empty: PeerTrialEvaluation = {
    configured,
    source: 'absent',
    observedAt: null,
    adapter: null,
    rule: null,
    submissions: [],
    counts: null,
    best: null,
    perMember: [],
    selection: null,
    hidden: { recorded: false },
    gaps: []
  }
  if (!configured) {
    return empty
  }
  const read = readJson(stateDir, PEER_TRIAL_EVALUATION_FILE, seams)
  if ('gap' in read) {
    return { ...empty, gaps: [read.gap] }
  }
  const parsed = evaluationDocumentSchema.safeParse(read.value)
  if (!parsed.success) {
    return {
      ...empty,
      gaps: [
        {
          code: 'overview_unreadable',
          detail: `${PEER_TRIAL_EVALUATION_FILE} is not a ${PEER_TRIAL_OVERVIEW_SCHEMA_VERSION} evaluation projection`
        }
      ]
    }
  }
  const document = parsed.data
  return {
    configured: true,
    source: 'runner_projection',
    observedAt: document.observedAt ?? null,
    adapter: document.adapter ?? null,
    rule: document.rule ?? null,
    submissions: document.submissions.map((row) => ({
      submissionId: row.submissionId,
      memberId: row.memberId,
      requestId: row.requestId ?? null,
      state: row.state,
      acceptedAt: row.acceptedAt ?? null,
      finishedAt: row.finishedAt ?? null,
      outcome: row.outcome ?? null,
      score: row.score ?? null,
      reason: row.reason ?? null,
      candidateSha256: row.candidateSha256 ?? null,
      eligible: row.eligible,
      late: row.late
    })),
    counts: document.counts ?? null,
    best: document.best
      ? {
          submissionId: document.best.submissionId,
          memberId: document.best.memberId,
          score: document.best.score,
          source: document.best.source
        }
      : null,
    perMember: document.perMember.map((row) => ({
      memberId: row.memberId,
      submissionId: row.submissionId,
      score: row.score,
      acceptedAt: row.acceptedAt ?? null,
      finishedAt: row.finishedAt ?? null
    })),
    selection: document.selection
      ? {
          frozen: document.selection.frozen,
          selectionHash: document.selection.selectionHash ?? null,
          frozenAt: document.selection.frozenAt ?? null
        }
      : null,
    hidden: { recorded: document.hidden.recorded },
    gaps: normalizeGaps(document.gaps)
  }
}

/** A bounded tail of the Runner's journal: the activity rail, never a reconstructed state. */
export function readPeerActivity(
  stateDir: string | null,
  options: { journal: PeerJournalLinesRead; limit?: number }
): PeerTrialActivityPage | null {
  const { journal, limit = 50 } = options
  if (!stateDir || journal.gap || journal.records.length === 0) {
    return null
  }
  const records: PeerTrialActivityRecord[] = journal.records.slice(-limit).map((record) => ({
    seq: record.seq,
    observedAt: record.observedAt ?? null,
    state: record.state,
    event: record.event,
    memberId: record.memberId ?? null,
    slotId: record.slotId ?? null,
    reason: record.reason ?? null
  }))
  return {
    source: 'runner_journal',
    records,
    totalRecords: journal.records.length,
    truncated: journal.records.length > records.length
  }
}

export type PeerOverviewProjection = PeerTrialOverview

export function readPeerOverview(
  stateDir: string | null,
  options: {
    evaluatorConfigured: boolean
    activityLimit: number
    seams?: Partial<PeerOverviewSeams>
    journalLines?: PeerJournalLinesRead | null
  }
): PeerOverviewProjection {
  const {
    evaluatorConfigured,
    activityLimit,
    seams = {},
    journalLines = null
  } = options
  const members = readPeerMembers(stateDir, seams)
  const evaluation = readPeerEvaluation(stateDir, {
    configured: evaluatorConfigured,
    seams
  })
  const activity = journalLines ? readPeerActivity(stateDir, { journal: journalLines, limit: activityLimit }) : null
  return {
    schemaVersion: PEER_TRIAL_OVERVIEW_SCHEMA_VERSION,
    members: members.members,
    membersObservedAt: members.observedAt,
    activity,
    evaluation,
    gaps: [
      ...members.gaps,
      ...(activity === null
        ? [{ code: 'activity_unavailable', detail: 'no Runner journal lines to read' }]
        : [])
    ]
  }
}
