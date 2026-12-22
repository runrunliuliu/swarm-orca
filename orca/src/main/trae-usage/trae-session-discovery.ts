import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { isMissingPathError } from '../usage/usage-file-errors'
import type { TraeUsageProcessedFile } from './types'

export type TraeSessionLogRef = TraeUsageProcessedFile & {
  /** Session the rollout belongs to: the UUID suffix of `rollout-<ts>-<uuid>.jsonl`. */
  sessionId: string
}

const SESSION_ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

/**
 * Trae CLI (traecli, a codex-ark fork) keeps one rollout JSONL per session under
 * `~/.trae/cli/sessions/YYYY/MM/DD/rollout-<ts>-<session-id>.jsonl` — the same
 * layout Codex uses, one level deeper (`cli/` between home and `sessions/`).
 */
export function resolveTraeSessionsDir(override?: string): string {
  const trimmed = override?.trim()
  if (trimmed) {
    return trimmed
  }
  const traeHome = process.env.TRAE_HOME?.trim()
  return join(traeHome || join(homedir(), '.trae'), 'cli', 'sessions')
}

function sessionIdOf(fileName: string): string {
  const match = SESSION_ID_RE.exec(fileName)
  return match ? match[1] : basename(fileName).replace(/\.jsonl$/, '')
}

async function listJsonlFiles(dirPath: string, depth: number, out: string[]): Promise<void> {
  if (depth < 0) {
    return
  }
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) {
      return
    }
    throw error
  }
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      await listJsonlFiles(full, depth - 1, out)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full)
    }
  }
}

/**
 * Lists every rollout log under the sessions root, sorted by path so ownership
 * claims are deterministic. Files that vanished or are unreadable are skipped.
 */
export async function listTraeSessionLogs(
  sessionsDir = resolveTraeSessionsDir()
): Promise<TraeSessionLogRef[]> {
  const paths: string[] = []
  await listJsonlFiles(sessionsDir, 4, paths)
  paths.sort()
  const logs: TraeSessionLogRef[] = []
  for (const path of paths) {
    try {
      const fileStat = await stat(path)
      if (fileStat.isFile()) {
        logs.push({
          path,
          mtimeMs: fileStat.mtimeMs,
          size: fileStat.size,
          sessionId: sessionIdOf(basename(path))
        })
      }
    } catch {
      // Vanished mid-scan; the next scan retries it.
    }
  }
  return logs
}
