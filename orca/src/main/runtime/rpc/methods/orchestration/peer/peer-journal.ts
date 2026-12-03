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
 * The record is read leniently — the Runner owns the rest of its own line — but `state` is required
 * to be a non-empty string, because an empty one would read as a finished trial.
 */
const journalRecordSchema = z.object({
  schemaVersion: z.literal(PEER_TRIAL_JOURNAL_SCHEMA_VERSION),
  state: z.string().min(1).max(64),
  observedAt: z.iso.datetime({ offset: true }).optional()
})

export type PeerJournalGap = { code: string; detail: string }

export type PeerJournalRead = {
  record: PeerTrialJournalRecord | null
  gap: PeerJournalGap | null
}

export type PeerJournalSeams = { readFile: (path: string) => string }

const defaultSeams: PeerJournalSeams = { readFile: (path) => readFileSync(path, 'utf8') }

export function readPeerTrialJournal(
  stateDir: string | null,
  seams: Partial<PeerJournalSeams> = defaultSeams
): PeerJournalRead {
  const readFile = seams.readFile ?? defaultSeams.readFile
  if (!stateDir) {
    return {
      record: null,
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
      record: null,
      gap: {
        code: 'runner_journal_unavailable',
        detail: `no Runner journal at ${path}; the trial state is unknown, not finished`
      }
    }
  }
  const lines = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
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
