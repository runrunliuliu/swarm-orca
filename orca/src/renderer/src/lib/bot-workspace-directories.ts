import type { BotWorkspaceDirectories } from '../../../shared/ui-chrome-types'
import type { GlobalSettings } from '../../../shared/global-settings-types'
import { isPairedWebClientWindow } from './desktop-window-chrome'

const EMPTY_BOT_DIRECTORIES: BotWorkspaceDirectories = { botHome: '', botCwd: '' }
let cachedBotDirectories: Promise<BotWorkspaceDirectories> | null = null

export function resetBotWorkspaceDirectoriesCacheForTests(): void {
  cachedBotDirectories = null
}

export async function loadBotWorkspaceDirectories(): Promise<BotWorkspaceDirectories> {
  if (isPairedWebClientWindow()) {
    return EMPTY_BOT_DIRECTORIES
  }
  if (!cachedBotDirectories) {
    const api = window.api?.app
    cachedBotDirectories = api?.getBotWorkspaceDirectories
      ? api.getBotWorkspaceDirectories().catch(() => EMPTY_BOT_DIRECTORIES)
      : Promise.resolve(EMPTY_BOT_DIRECTORIES)
  }
  return cachedBotDirectories
}

export function resolveBotExecutionDirectory(
  directories: BotWorkspaceDirectories | null | undefined,
  settings?: Pick<GlobalSettings, 'botCwd'> | null
): string | undefined {
  const configured = settings?.botCwd?.trim()
  if (configured) {
    return configured
  }
  return directories?.botCwd?.trim() || directories?.botHome?.trim() || undefined
}
