import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { PEER_TRIAL_LOG_FILE } from '../../../../../../shared/peer-trial'

/**
 * The scheduler's own output, read back for diagnosis only.
 *
 * Why the bridge reads it at all: the Runner's journal can only describe a trial it got far enough
 * to start, while a refusal over the plan, the state directory or the environment happens before
 * the first journal line. Those refusals are printed as one JSON line, so the log is the only place
 * they exist — and a status that reports "unknown" without it is indistinguishable from a hang.
 *
 * The log is not evidence about the trial: the state stays the journal's answer, and this reader
 * never invents one. The tail is bounded, so a trial that streams for hours cannot flood a response.
 */
export const PEER_SCHEDULER_LOG_TAIL_BYTES = 8 * 1024
/**
 * The projection boundary. `scheduler.log` is a local, `0600` diagnostic that may quote the argument
 * vector or an OS error path verbatim; `peerStatus` is a response. So a refusal crosses over as an
 * enumerated code plus a fixed set of fields whose values look like identifiers — never as the
 * Runner's message, never as a bare string, and never as a path.
 */
const SAFE_DETAIL_FIELDS = new Set([
  'code',
  'field',
  'reason',
  'state',
  'stage',
  'computed',
  'memberId',
  'slotId'
])
/** A token (no spaces, no quotes, no leading `/`), so a sentence or a host path cannot be a value. */
const SAFE_DETAIL_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
const MAX_REFUSAL_DETAIL_CHARS = 300
/** `peer_async_error` and friends: a code, never a sentence and never an arbitrary log line. */
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/

export type PeerSchedulerRefusal = { code: string; detail: string }

/**
 * The last refusal the scheduler printed, or `null` when the log says nothing of the kind.
 *
 * Only the final non-empty line counts: `peer_runner.py` prints its refusal immediately before it
 * exits, so an earlier refusal that a restart recovered from is not reported as this one.
 */
export function readPeerSchedulerRefusal(
  stateDir: string | null,
  tailBytes = PEER_SCHEDULER_LOG_TAIL_BYTES
): PeerSchedulerRefusal | null {
  if (!stateDir) {
    return null
  }
  const tail = readTail(join(stateDir, PEER_TRIAL_LOG_FILE), tailBytes)
  if (tail === null) {
    return null
  }
  const lines = tail
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const last = lines.at(-1)
  if (last === undefined) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(last)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const record = parsed as Record<string, unknown>
  const code = record.error
  if (record.ok !== false || typeof code !== 'string' || !REFUSAL_CODE.test(code)) {
    return null
  }
  return { code, detail: summarise(record.details) }
}

/** `details` is Runner-owned; only the enumerated fields with identifier-shaped values cross over. */
function summarise(details: unknown): string {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    // Why a bare string is dropped rather than trimmed: the Runner's free text is exactly what can
    // quote an argument value, and a string has no field to allowlist.
    return ''
  }
  const pairs: string[] = []
  for (const [key, value] of Object.entries(details).sort(([a], [b]) => a.localeCompare(b))) {
    if (
      !SAFE_DETAIL_FIELDS.has(key) ||
      typeof value !== 'string' ||
      !SAFE_DETAIL_VALUE.test(value)
    ) {
      continue
    }
    pairs.push(`${key}=${value}`)
  }
  return truncate(pairs.join(' '), MAX_REFUSAL_DETAIL_CHARS)
}

function truncate(text: string, limit: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine
}

/**
 * The last `maxBytes` of the file, or `null` when it cannot be read.
 *
 * A read that starts mid-file drops its first, partial line: half a JSON object is not a record.
 */
function readTail(path: string, maxBytes: number): string | null {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  try {
    const { size } = fstatSync(fd)
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    if (length === 0) {
      return ''
    }
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, start)
    const text = buffer.toString('utf8')
    if (start === 0) {
      return text
    }
    const newline = text.indexOf('\n')
    return newline === -1 ? '' : text.slice(newline + 1)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}
