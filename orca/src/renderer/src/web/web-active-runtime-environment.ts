import { readStoredWebRuntimeEnvironment } from './web-runtime-environment'

// The paired environment id is fixed for the page lifetime once pairing lands
// (re-pairing reloads the document), but the first reads can race the pairing
// write — only a non-null id is cached so a later read still sees it.
let cachedEnvironmentId: string | null = null

/** Id of the runtime environment this web client is paired with, or null when
 *  the stored pairing is absent/invalid. Safe to call from store selectors. */
export function getActiveWebRuntimeEnvironmentId(): string | null {
  if (cachedEnvironmentId) {
    return cachedEnvironmentId
  }
  const id = readStoredWebRuntimeEnvironment()?.id ?? null
  if (id) {
    cachedEnvironmentId = id
  }
  return id
}
