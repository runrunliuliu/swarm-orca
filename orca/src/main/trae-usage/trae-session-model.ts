import { existsSync, openSync, readSync, closeSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveTraeSessionsDir } from './trae-session-discovery'

// Auto-evolve AE-15 post-launch evidence for Trae CLI: hook status rows carry
// the provider session id without a model field, so the launched model is read
// back from the session's rollout JSONL (`turn_context.payload.model`).
// Synchronous and bounded: scans newest date directories first and reads only
// the head of the matching `rollout-*-<session-id>.jsonl`.

const MAX_HEAD_BYTES = 512 * 1024
const MAX_LINE_BYTES = 128 * 1024
const MAX_SEARCH_DEPTH = 4
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractTurnContextModel(record: unknown): string | null {
  if (!isRecord(record) || record.type !== 'turn_context' || !isRecord(record.payload)) {
    return null
  }
  const direct = record.payload.model
  if (typeof direct === 'string' && direct.trim() !== '') {
    return direct.trim()
  }
  const collab = record.payload.collaboration_mode
  if (isRecord(collab) && isRecord(collab.settings)) {
    const nested = collab.settings.model
    if (typeof nested === 'string' && nested.trim() !== '') {
      return nested.trim()
    }
  }
  return null
}

function readRolloutHeadModel(path: string): string | null {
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
        const model = extractTurnContextModel(JSON.parse(line))
        if (model !== null) {
          return model
        }
      } catch {
        // Ignore truncated tail lines or non-JSON records.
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

function findSessionRolloutPath(dirPath: string, suffix: string, depth: number): string | null {
  if (depth < 0 || !existsSync(dirPath)) {
    return null
  }
  let entries
  try {
    entries = readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return null
  }
  // Search newest date buckets (YYYY/MM/DD) first so fresh launches resolve fast.
  entries.sort((a, b) => b.name.localeCompare(a.name))
  for (const entry of entries) {
    if (entry.isFile() && (entry.name.endsWith(suffix) || entry.name === `${suffix.slice(1)}`)) {
      return join(dirPath, entry.name)
    }
  }
  if (depth === 0) {
    return null
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = findSessionRolloutPath(join(dirPath, entry.name), suffix, depth - 1)
      if (found) {
        return found
      }
    }
  }
  return null
}

/** The model a Trae CLI session launched with, or null when the rollout cannot
 *  be found or carries no `turn_context` model evidence. `sessionId` is the
 *  hook row's `providerSession.id`. */
export function readTraeSessionModel(
  sessionId: string,
  sessionsDir = resolveTraeSessionsDir()
): string | null {
  const trimmed = sessionId.trim()
  if (trimmed === '' || !SESSION_ID_RE.test(trimmed)) {
    return null
  }
  const rolloutPath = findSessionRolloutPath(sessionsDir, `-${trimmed}.jsonl`, MAX_SEARCH_DEPTH)
  if (!rolloutPath) {
    return null
  }
  return readRolloutHeadModel(rolloutPath)
}
