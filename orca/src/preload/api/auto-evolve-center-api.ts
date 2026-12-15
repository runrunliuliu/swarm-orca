import type {
  AutoEvolveCenterRequest,
  AutoEvolveCenterResult
} from '../../shared/auto-evolve-center-types'

export type AutoEvolveCenterApi = {
  /** Single entry point; the main process whitelists the five center actions. */
  request: (request: AutoEvolveCenterRequest) => Promise<AutoEvolveCenterResult>
}
