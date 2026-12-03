import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  PEER_TRIAL_JOURNAL_FILE,
  PEER_TRIAL_JOURNAL_SCHEMA_VERSION,
  type PeerTrialJournalRecord
} from '../../../../../../shared/peer-trial'

/**
 * The Runner's versioned journal is the only authority on the trial state machine (M0 §5.7). The
 * bridge does not infer a state, does not count events into one, and does not treat a dead scheduler
 * as a finished trial: when the journal is not there, the trial state is `unknown` and the reason is
 * a reported gap.
 *
 * Two reads share the file. The **last line** answers "what state is this trial in"; a bounded
 * **tail** feeds the Overview's activity rail. Both are the Runner's own records — the bridge never
 * reconstructs an event or turns a missing line into a fabricated step.
 *
 * The record is read leniently — the Runner owns the rest of its own line — but `state` is required
 * to be a non-empty string, because an empty one would read as a finished trial.
 */
const journalRecordSchema = z.object({
  schemaVersion: z.literal(PEER_TRIAL_JOURNAL_SCHEMA_VERSION),
  seq: z.number().int().min(1).optional(),
  state: z.string().min(1).max(64),
  event: z.string().min(1).max(64).optional(),
  observedAt: z.iso.datetime({ offset: true }).optional(),
  details: z.record(z.string(), z.unknown()).optional()
})

export type PeerJournalGap = { code: string; detail: string }

export type PeerJournalRead = {
  record: PeerTrialJournalRecord | null
  gap: PeerJournalGap | null
}

export type PeerJournalLine = {
  seq: number
  state: string
  event: string
  observedAt: string | null
  memberId: string | null
  slotId: string | null
  reason: string | null
}

export type PeerJournalLinesRead = {
  records: PeerJournalLine[]
  gap: PeerJournalGap | null
}

export type PeerJournalSeams = { readFile: (path: string) => string }

const defaultSeams: PeerJournalSeams = { readFile: (path) => readFileSync(path, 'utf8') }

function readLines(stateDir: string | null, seams: Partial<PeerJournalSeams>): {
  lines: string[]
  path: string | null
  gap: PeerJournalGap | null
} {
  const readFile = seams.readFile ?? defaultSeams.readFile
  if (!stateDir) {
    return {
      lines: [],
      path: null,
      gap: {
        code: 'runner_journal_unavailable',
        detail: 'the launch recorded no trial state directory'
      }
    }
  }
  const path = join(stateDir, PEER_TRIAL_JOURNAL_FILE)
  let content: string
  try {
    content = readFile(path)
  } catch {
    return {
      lines: [],
      path,
      gap: {
        code: 'runner_journal_unavailable',
        detail: `no Runner journal at ${path}; the trial state is unknown, not finished`
      }
    }
  }
  return {
    lines: content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
    path,
    gap: null
  }
}

/** The bounded tail the activity rail renders: an unknown `seq` keeps file order. */
export function readPeerTrialJournalLines(
  stateDir: string | null,
  seams: Partial<PeerJournalSeams> = defaultSeams
): PeerJournalLinesRead {
  const { lines, path, gap } = readLines(stateDir, seams)
  if (gap) {
    return { records: [], gap }
  }
  if (lines.length === 0) {
    return {
      records: [],
      gap: { code: 'runner_journal_unreadable', detail: `${path} has no journal record yet` }
    }
  }
  const records: PeerJournalLine[] = []
  for (const [index, line] of lines.entries()) {
    let parsed: z.infer<typeof journalRecordSchema>
    try {
      parsed = journalRecordSchema.parse(JSON.parse(line))
    } catch {
      // One unreadable line is skipped, and the tail read still answers; the gap names the index so
      // a torn write is visible rather than silently dropped.
      records.push({
        seq: index + 1,
        state: 'unknown',
        event: 'journal_line_unreadable',
        observedAt: null,
        memberId: null,
        slotId: null,
        reason: null
      })
      continue
    }
    const details = parsed.details ?? {}
    const text = (key: string): string | null => {
      const value = details[key]
      return typeof value === 'string' ? value : null
    }
    records.push({
      seq: parsed.seq ?? index + 1,
      state: parsed.state,
      event: parsed.event ?? 'recorded',
      observedAt: parsed.observedAt ?? null,
      memberId: text('memberId'),
      slotId: text('slotId'),
      reason: text('reason') ?? text('code')
    })
  }
  return { records, gap: null }
}

export function readPeerTrialJournal(
  stateDir: string | null,
  seams: Partial<PeerJournalSeams> = defaultSeams
): PeerJournalRead {
  const { lines, path, gap } = readLines(stateDir, seams)
  if (gap) {
    return { record: null, gap }
  }
  const last = lines.at(-1)
  if (!last) {
    return {
      record: null,
      gap: { code: 'runner_journal_unreadable', detail: `${path} has no journal record yet` }
    }
  }
  try {
    const parsed = journalRecordSchema.parse(JSON.parse(last))
    return {
      record: {
        schemaVersion: PEER_TRIAL_JOURNAL_SCHEMA_VERSION,
        state: parsed.state,
        ...(parsed.observedAt ? { observedAt: parsed.observedAt } : {})
      },
      gap: null
    }
  } catch {
    return {
      record: null,
      gap: {
        code: 'runner_journal_unreadable',
        detail: `the last record in ${path} is not a ${PEER_TRIAL_JOURNAL_SCHEMA_VERSION} journal line`
      }
    }
  }
}
