/**
 * One tolerant read of `<archive root>/index.jsonl` — the delivery evidence index appended by
 * `swarm/delivery_archive.py` — reduced to "which issues completed, and when".
 *
 * Same contract as `retrospective-index-rows.ts`: an unparsable line is counted with its
 * 1-based line number, never silently dropped; a missing final newline is a torn tail, reported
 * separately. The writer's rows carry `kind: "archive" | "none"`; only rows with a positive
 * integer `issue` are completions (trial rows and `issue: null` are not issues).
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord } from '../../shared/unknown-record'
import type { CompletedIssueEvent } from '../../shared/task-workbench-completed-issues-types'

export const DELIVERY_INDEX_FILE = 'index.jsonl'

export type DeliveryIndexRead =
  | { status: 'missing' }
  | { status: 'unreadable' }
  | {
      status: 'ok'
      events: CompletedIssueEvent[]
      skipped: number
      tailIncomplete: boolean
    }

function eventOf(value: unknown): CompletedIssueEvent | null {
  if (!isRecord(value)) {
    return null
  }
  if (value.kind !== 'archive' && value.kind !== 'none') {
    return null
  }
  const issue = value.issue
  const completedAt = value.created_at
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0) {
    return null
  }
  if (typeof completedAt !== 'string' || completedAt.trim().length === 0) {
    return null
  }
  return { issue, completedAt }
}

export function readCompletedIssueEvents(archiveRoot: string): DeliveryIndexRead {
  let raw: Buffer
  try {
    raw = readFileSync(join(archiveRoot, DELIVERY_INDEX_FILE))
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return { status: 'missing' }
    }
    return { status: 'unreadable' }
  }
  const terminated = raw.length === 0 || raw.at(-1) === 0x0a
  const events: CompletedIssueEvent[] = []
  let skipped = 0
  let start = 0
  for (let index = 0; index <= raw.length; index += 1) {
    if (index === raw.length || raw.at(index) === 0x0a) {
      const text = raw.subarray(start, index).toString('utf8')
      start = index + 1
      if (text.trim().length === 0) {
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        skipped += 1
        continue
      }
      const event = eventOf(parsed)
      if (event !== null) {
        events.push(event)
      }
    }
  }
  return { status: 'ok', events, skipped, tailIncomplete: !terminated }
}
