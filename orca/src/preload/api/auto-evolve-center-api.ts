import type {
  AutoEvolveCenterFeedMessage,
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveLiveRequest,
  AutoEvolveLiveResult
} from '../../shared/auto-evolve-center-types'

export type AutoEvolveCenterApi = {
  /** Single entry point; the main process whitelists the center actions. */
  request: (request: AutoEvolveCenterRequest) => Promise<AutoEvolveCenterResult>
  /** Host-private live discovery & issue-filing configuration (#341). */
  live: (request: AutoEvolveLiveRequest) => Promise<AutoEvolveLiveResult>
  /** App-resident snapshot feed (#392): pushes shared state to every window;
   *  returns the unsubscribe function. */
  subscribeFeed: (
    listener: (message: AutoEvolveCenterFeedMessage) => void
  ) => () => void
  /** Ask the resident feed for a coalesced read; resolves when it settles. */
  refreshFeed: () => Promise<void>
}
