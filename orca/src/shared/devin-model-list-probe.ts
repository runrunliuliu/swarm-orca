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

/** `model_uid` → family id for every variant the catalog lists. A uid claimed
 *  by two different families is dropped entirely: routing attribution must
 *  never guess, and an ambiguous variant stays unattributed. */
export function parseDevinModelVariantIndex(stdout: string): ReadonlyMap<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return new Map()
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.families)) {
    return new Map()
  }
  const byVariant = new Map<string, string>()
  const conflicts = new Set<string>()
  for (const family of parsed.families) {
    if (!isRecord(family)) {
      continue
    }
    const slug = typeof family.slug === 'string' ? family.slug.trim() : ''
    const uid = typeof family.family_uid === 'string' ? family.family_uid.trim() : ''
    const familyId = slug !== '' ? slug : uid
    if (familyId === '' || !Array.isArray(family.variants)) {
      continue
    }
    for (const variant of family.variants) {
      if (!isRecord(variant)) {
        continue
      }
      const modelUid = typeof variant.model_uid === 'string' ? variant.model_uid.trim() : ''
      if (modelUid === '' || conflicts.has(modelUid)) {
        continue
      }
      const existing = byVariant.get(modelUid)
      if (existing === undefined) {
        byVariant.set(modelUid, familyId)
      } else if (existing !== familyId) {
        byVariant.delete(modelUid)
        conflicts.add(modelUid)
      }
    }
  }
  return byVariant
}

export function parseDevinModelList(stdout: string): CommitMessageModel[] {
  return parseDevinModelFamilies(stdout).map((model) => ({
    id: model.id,
    label: model.label
  }))
}
