import { existsSync, openSync, readSync, closeSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveCodebuddyProjectsDir } from './codebuddy-session-discovery'

// Auto-evolve AE-15 post-launch evidence for CodeBuddy (issue #324): the hook
// status row carries the provider session id but no model, so the launched
// model is read back from the session's own JSONL transcript —
// `providerData.model` on its records. Synchronous and bounded: only the head
// of the file is read (the model is fixed at session start) and only the
// main `<session-id>.jsonl`, never subagent transcripts.

const MAX_HEAD_BYTES = 512 * 1024
const MAX_LINE_BYTES = 64 * 1024
// Session ids become path segments; anything else is not a CodeBuddy session.
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractModel(record: unknown): string | null {
  if (!isRecord(record)) {
    return null
  }
  const providerData = record.providerData
  if (!isRecord(providerData)) {
    return null
  }
  for (const key of ['model', 'requestModelId', 'requestModelName'] as const) {
    const value = providerData[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return null
}

function readSessionHeadModel(path: string): string | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(MAX_HEAD_BYTES)
    const bytesRead = readSync(fd, buffer, 0, MAX_HEAD_BYTES, 0)
    const head = buffer.subarray(0, bytesRead).toString('utf8')
    for (const line of head.split('\n')) {
      if (line.length === 0 || line.length > MAX_LINE_BYTES) {
        continue
      }
      try {
        const model = extractModel(JSON.parse(line))
        if (model !== null) {
          return model
        }
      } catch {
        // A truncated tail line or non-JSON record carries no model.
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close failures on a read-only fd.
      }
    }
  }
}

/** The model a CodeBuddy session launched with, or null when the transcript
 *  cannot be found or carries no model evidence. `sessionId` is the hook
 *  row's `providerSession.id`; the file lives at
 *  `~/.codebuddy/projects/<bucket>/<session-id>.jsonl`. */
export function readCodebuddySessionModel(
  sessionId: string,
  projectsDir = resolveCodebuddyProjectsDir()
): string | null {
  if (sessionId.trim() === '' || !SESSION_ID_RE.test(sessionId)) {
    return null
  }
  let buckets: string[]
  try {
    buckets = readdirSync(projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return null
  }
  for (const bucket of buckets) {
    const path = join(projectsDir, bucket, `${sessionId}.jsonl`)
    if (existsSync(path)) {
      return readSessionHeadModel(path)
    }
  }
  return null
}
