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
