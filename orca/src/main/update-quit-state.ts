/**
 * Desktop auto-update is removed in this fork: Orca never quits in order to install an update.
 *
 * The predicate is kept as a named function rather than inlined as `false` because five teardown,
 * crash-reporting and window-lifecycle call sites read it to decide "was this a normal exit?" —
 * suppressing a crash report, skipping a flush, refusing to reopen a window. Rewriting those call
 * sites is a much larger behavioural risk than one constant answer, and `false` is what the removal
 * actually means: no exit from here on is an update exit.
 */
export function isQuittingForUpdate(): boolean {
  return false
}
