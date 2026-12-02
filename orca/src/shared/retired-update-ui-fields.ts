/**
 * Desktop auto-update is gone (this fork never checks, downloads or installs an app update), so the
 * UI fields that only it wrote are retired: `dismissedUpdateVersion`, `lastUpdateCheckAt`, the two
 * nudge ids, the dev channel override and the one-shot reassurance flag.
 *
 * Retiring a field is not the same as erasing its traces, and two of them outlive the code:
 *
 * - An existing store file still carries the keys. `normalizeLoadedUiState` strips them while loading
 *   (that object becomes `state.ui`, which the save writer serializes wholesale) and marks the profile
 *   for saving, so one launch rewrites the file without them. No version-gated migration pass.
 * - A client built before the removal (paired web/mobile shell, relay peer) can still send them in
 *   `ui.set`, whose schema is strict: an unlisted key makes the dispatcher reject the client's
 *   ENTIRE payload — sidebar widths, filters and agent acks included. So the keys stay listed in
 *   `UiUpdateFields` as unknown/optional values and are dropped here, exactly like the
 *   pairing-local fields.
 *
 * Nothing writes them again, so this tolerance is the whole migration story.
 */
export const RETIRED_UPDATE_UI_FIELDS = [
  'dismissedUpdateVersion',
  'lastUpdateCheckAt',
  'pendingUpdateNudgeId',
  'dismissedUpdateNudgeId',
  'releaseChannelOverride',
  'updateReassuranceSeen'
] as const

export type RetiredUpdateUiField = (typeof RETIRED_UPDATE_UI_FIELDS)[number]

const RETIRED_UPDATE_UI_FIELD_SET: ReadonlySet<string> = new Set(RETIRED_UPDATE_UI_FIELDS)

// Accepts any object: the ui.set seam passes the zod-inferred update type, whose optionality
// differs from the persisted shape.
export function omitRetiredUpdateUiFields<T extends object>(
  state: T
): Omit<T, RetiredUpdateUiField> {
  return Object.fromEntries(
    Object.entries(state).filter(([key]) => !RETIRED_UPDATE_UI_FIELD_SET.has(key))
  ) as Omit<T, RetiredUpdateUiField>
}
