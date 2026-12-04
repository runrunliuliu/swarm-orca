import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { PEER_TRIAL_LOG_FILE } from '../../../../../../shared/peer-trial'
import { CREDENTIAL_NAME } from './peer-policy'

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
 * A refusal reaches an RPC response, so it is bounded twice and stripped of host paths: the log is
 * host state, the gap is not a way to read it back.
 */
const MAX_REFUSAL_DETAIL_CHARS = 300
const MAX_REFUSAL_VALUE_CHARS = 120
/** `peer_async_error` and friends: a code, never a sentence and never an arbitrary log line. */
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/
/**
 * An absolute host path inside a free-form message (`ENOENT: '/srv/work/plan.v1.json'`). Relative
 * paths name trial artifacts and stay; a URL's `//` cannot match, because a segment needs one
 * non-slash character after each separator.
 */
const ABSOLUTE_PATH =
  /(^|[\s("'=:])((?:\/(?:[^\s"'()/]+\/?)+)|(?:[A-Za-z]:[\\/][^\s"'()]+)|(?:~\/[^\s"'()]+))/g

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

/** `details` is Runner-owned and flat in practice; anything else is described, not serialised. */
function summarise(details: unknown): string {
  if (typeof details === 'string' || typeof details === 'number' || typeof details === 'boolean') {
    return clean(String(details))
  }
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    return ''
  }
  const pairs: string[] = []
  for (const [key, value] of Object.entries(details).sort(([a], [b]) => a.localeCompare(b))) {
    // Why dropped rather than redacted: a credential-shaped field has no diagnostic value that
    // justifies carrying its name or its length into a response.
    if (CREDENTIAL_NAME.test(key)) {
      continue
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      pairs.push(`${key}=${clean(String(value))}`)
    }
  }
  return truncate(pairs.join(' '), MAX_REFUSAL_DETAIL_CHARS)
}

function clean(value: string): string {
  return truncate(value.replace(ABSOLUTE_PATH, '$1<path>'), MAX_REFUSAL_VALUE_CHARS)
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
