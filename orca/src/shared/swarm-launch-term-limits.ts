/**
 * Upper bounds and the persisted-shape version for the structured launch terms.
 *
 * Their own module so the model, the form and the serializers can all import them without the
 * model having to re-export values back into the modules it depends on.
 */

/** A typo, not a Run budget. Kept equal to the `max_workers` bound so both fields agree. */
export const MAX_SWARM_TERM_USD = 1_000_000

/** Attempts per Task: 1 is a legitimate value ("no retry"), 0 is not. */
export const MAX_SWARM_TERM_ATTEMPTS = 1000

/** Bumped only when the persisted shape changes; a mismatch reads as "no structured terms". */
export const SWARM_LAUNCH_TERMS_VERSION = 1 as const
