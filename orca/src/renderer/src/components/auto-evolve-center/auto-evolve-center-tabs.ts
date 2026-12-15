export type AutoEvolveCenterTab = 'tasks' | 'decisions' | 'reviews' | 'evolve'

export type AutoEvolveCenterStream = 'decisions' | 'reviews' | 'notifications'

/** Which center stream a top-bar tab should open on. */
export function streamForTab(tab: AutoEvolveCenterTab): AutoEvolveCenterStream {
  if (tab === 'reviews') {
    return 'reviews'
  }
  return 'decisions'
}
