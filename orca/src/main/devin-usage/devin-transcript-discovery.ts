import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isMissingPathError } from '../usage/usage-file-errors'

export type DevinTranscriptRef = {
  path: string
}

/**
 * Lists `*.json` transcripts under each root. Both `transcripts/` and
 * `agent_logs/` are flat directories of whole-document ATIF files; the same
 * session can appear in both, which the scanner's event-key claims dedupe.
 * Sorted by path so ownership claims are deterministic.
 */
export async function listDevinTranscriptFiles(
  transcriptDirs: readonly string[]
): Promise<DevinTranscriptRef[]> {
  const refs: DevinTranscriptRef[] = []
  for (const dir of transcriptDirs) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (isMissingPathError(error)) {
        continue
      }
      throw error
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        refs.push({ path: join(dir, entry.name) })
      }
    }
  }
  return refs.sort((left, right) => left.path.localeCompare(right.path))
}
