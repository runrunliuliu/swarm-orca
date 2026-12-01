import type { EvidenceArchive } from '../../shared/evidence-archive'
import { parseEvidenceArchiveFlag } from '../../shared/evidence-archive'
import { RuntimeClientError } from '../runtime-client'

/**
 * `--archive-directory <absolute path | none:<reason> | null>` → the declaration the runtime stores.
 *
 * Why one flag covers both states: "where is it" and "why is there none" are one decision, and a
 * single flag keeps "not given" (leave the declaration alone) distinguishable from both.
 */
export function parseArchiveDirectoryFlag(
  value: string | undefined
): EvidenceArchive | null | undefined {
  if (value === undefined) {
    return undefined
  }
  if (value === 'null') {
    return null
  }
  try {
    return parseEvidenceArchiveFlag(value, Date.now())
  } catch (error) {
    throw new RuntimeClientError('invalid_argument', (error as Error).message)
  }
}
