import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult,
  AutoEvolveLiveRequest,
  AutoEvolveLiveResult
} from '../../shared/auto-evolve-center-types'

export type AutoEvolveCenterApi = {
  /** Single entry point; the main process whitelists the five center actions. */
  request: (request: AutoEvolveCenterRequest) => Promise<AutoEvolveCenterResult>
  /** Host-private live discovery & issue-filing configuration (#341). */
  live: (request: AutoEvolveLiveRequest) => Promise<AutoEvolveLiveResult>
}
