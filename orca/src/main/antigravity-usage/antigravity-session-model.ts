import { existsSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { resolveAntigravityDataRootDir } from './antigravity-conversation-db'

// Auto-evolve AE-15 post-launch evidence for Antigravity (issue #324): the
// hook status row carries the conversation id (`providerSession.id`) but no
// model, so the launched model is read back from the conversation's own
// transcript — `<dataRoot>/brain/<conversationId>/.system_generated/logs/
// transcript.jsonl`, whose records carry the exact launch slug in `model`.
// Synchronous and bounded: only the head of the file is read (the model is
// fixed at session start) and the conversation id is regex-validated before
// it becomes a path segment.

const MAX_HEAD_BYTES = 512 * 1024
const MAX_LINE_BYTES = 64 * 1024
// Conversation ids are directory names; anything else is not one of ours.
const CONVERSATION_ID_RE = /^[0-9a-zA-Z-]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractModel(record: unknown): string | null {
  if (!isRecord(record)) {
    return null
  }
  const model = record.model
  return typeof model === 'string' && model.trim() !== '' ? model.trim() : null
}

function readTranscriptHeadModel(path: string): string | null {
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

/** The model an Antigravity conversation launched with, or null when the
 *  transcript cannot be found or carries no model evidence. `conversationId`
 *  is the hook row's `providerSession.id`. */
export function readAntigravitySessionModel(
  conversationId: string,
  dataRootDir = resolveAntigravityDataRootDir()
): string | null {
  if (conversationId.trim() === '' || !CONVERSATION_ID_RE.test(conversationId)) {
    return null
  }
  const path = join(
    dataRootDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  )
  if (!existsSync(path)) {
    return null
  }
  return readTranscriptHeadModel(path)
}
