export type AutoEvolveCenterTab = 'tasks' | 'evolve'

export type AutoEvolveCenterStream = 'decisions' | 'reviews' | 'notifications'

/** The single Auto Evolve entry's internal view: overview first, streams on demand. */
export type AutoEvolveCenterView = 'overview' | AutoEvolveCenterStream
