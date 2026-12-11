import type { CommitMessageModel } from './commit-message-agent-spec'
import { labelFromModelId } from './model-id-label'

// Why: Devin has no user models.json — its model list is the account catalog,
// and `devin models list --format json` is the machine-readable surface the
// CLI publishes for exactly this kind of discovery (issue #250 follow-up).
export const DEVIN_MODEL_LIST_ARGS = ['models', 'list', '--format', 'json']

export type DevinModelFamily = { id: string; label: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One row per model family. `--model` accepts a family name, and the family
 *  slug is the stable handle the CLI prints (`SWE-2 Flash (swe-2-flash)`);
 *  `family_uid` is a dated snapshot id that rotates, so it is only a fallback.
 *  Effort variants stay in-session (`Alt+T`) — a flat family list is what a
 *  picker can show without inventing a second axis. */
export function parseDevinModelFamilies(stdout: string): DevinModelFamily[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return []
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.families)) {
    return []
  }
  const seen = new Set<string>()
  const result: DevinModelFamily[] = []
  for (const family of parsed.families) {
    if (!isRecord(family)) {
      continue
    }
    const slug = typeof family.slug === 'string' ? family.slug.trim() : ''
    const uid = typeof family.family_uid === 'string' ? family.family_uid.trim() : ''
    const id = slug !== '' ? slug : uid
    if (id === '' || seen.has(id)) {
      continue
    }
    seen.add(id)
    const label =
      typeof family.family_label === 'string' && family.family_label.trim() !== ''
        ? family.family_label.trim()
        : labelFromModelId(id)
    result.push({ id, label })
  }
  return result
}

export function parseDevinModelList(stdout: string): CommitMessageModel[] {
  return parseDevinModelFamilies(stdout).map((model) => ({
    id: model.id,
    label: model.label
  }))
}
