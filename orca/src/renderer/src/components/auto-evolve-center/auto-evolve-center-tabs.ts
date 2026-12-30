export type AutoEvolveCenterTab = 'tasks' | 'evolve'

export type AutoEvolveCenterStream = 'decisions' | 'reviews' | 'notifications'

/** The single Auto Evolve entry's internal view: overview first, streams on
 *  demand, plus the AE-14 read-only goals comparison, the AD2 per-project
 *  delivery settings (#697), Tick activity/logs (#365), and the host-local
 *  discovery & issue-filing configuration (#341). */
export type AutoEvolveCenterView =
  | 'overview'
  | 'goals'
  | 'delivery'
  | AutoEvolveCenterStream
  | 'activity'
  | 'discovery'

/** Top-level nav order (#718): overview, goals, decisions, reviews, then a
 *  slot reserved for the #717 Merge Train tab, then notifications and tick
 *  activity. Nothing renders in the reserved slot until #717 lands. */
export const AUTO_EVOLVE_CENTER_NAV_VIEWS: readonly AutoEvolveCenterView[] = [
  'overview',
  'goals',
  'decisions',
  'reviews',
  'notifications',
  'activity'
]

/** Low-frequency configuration views: reachable from the settings menu and
 *  deep links, never as top-level tabs. */
export const AUTO_EVOLVE_CENTER_SETTINGS_VIEWS: readonly AutoEvolveCenterView[] = [
  'delivery',
  'discovery'
]
