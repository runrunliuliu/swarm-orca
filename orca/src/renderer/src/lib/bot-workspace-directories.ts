import type { BotWorkspaceDirectories } from '../../../shared/ui-chrome-types'
import { isPairedWebClientWindow } from './desktop-window-chrome'

const EMPTY_BOT_DIRECTORIES: BotWorkspaceDirectories = { botHome: '', botCwd: '' }
let cachedBotDirectories = new Map<string, Promise<BotWorkspaceDirectories>>()

export function resetBotWorkspaceDirectoriesCacheForTests(): void {
  cachedBotDirectories = new Map()
}

export function invalidateBotWorkspaceDirectoriesCache(): void {
  cachedBotDirectories = new Map()
}

export async function loadBotWorkspaceDirectories(
  configuredBotCwd?: string | null
): Promise<BotWorkspaceDirectories> {
  if (isPairedWebClientWindow()) {
    return EMPTY_BOT_DIRECTORIES
  }
  const cacheKey = configuredBotCwd?.trim() ?? ''
  const cached = cachedBotDirectories.get(cacheKey)
  if (cached) {
    return cached
  }
  const api = window.api?.app
  const pending = api?.getBotWorkspaceDirectories
    ? api.getBotWorkspaceDirectories(configuredBotCwd).catch(() => EMPTY_BOT_DIRECTORIES)
    : Promise.resolve(EMPTY_BOT_DIRECTORIES)
  cachedBotDirectories.set(cacheKey, pending)
  return pending
}

export function resolveBotExecutionDirectory(
  directories: BotWorkspaceDirectories | null | undefined
): string | undefined {
  // Why: main resolves ~, relative paths, existence and external-path authorization; the
  // renderer must not bypass that with the raw settings string.
  return directories?.botCwd?.trim() || directories?.botHome?.trim() || undefined
}
