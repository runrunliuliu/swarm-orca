import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { app, ipcMain } from 'electron'
import { BotContextStore } from '../bot-context-store'
import type { BotContextAction } from '../../shared/bot-context'
import type { BotWorkspaceDirectories } from '../../shared/ui-chrome-types'
import type { Store } from '../persistence'
import { authorizeExternalPath } from './filesystem-auth'
import { ensureBotHomeTemplates } from '../bot-home-templates'

function expandHomePath(input: string, home: string): string {
  if (input === '~') {
    return home
  }
  if (input.startsWith(`~${path.sep}`)) {
    return path.join(home, input.slice(2))
  }
  if (process.platform === 'win32' && input.startsWith('~/')) {
    return path.join(home, input.slice(2))
  }
  return input
}

function resolveLocalDirectoryInput(input: string): string {
  const home = app.getPath('home')
  const expanded = expandHomePath(input, home)
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(home, expanded)
}

export function getDefaultBotHomePath(): string {
  return path.join(app.getPath('home'), '.orca', 'bot')
}

export async function ensureBotHomeDirectory(): Promise<string> {
  const botHome = getDefaultBotHomePath()
  await ensureBotHomeTemplates(botHome)
  authorizeExternalPath(botHome)
  return botHome
}

async function resolveAccessibleDirectory(
  input: string
): Promise<{ path: string } | { fallback: 'missing' | 'not-directory' }> {
  const resolved = resolveLocalDirectoryInput(input)
  const info = await stat(resolved).catch(() => null)
  if (!info) {
    return { fallback: 'missing' }
  }
  if (!info.isDirectory()) {
    return { fallback: 'not-directory' }
  }
  try {
    return { path: path.resolve(await realpath(resolved)) }
  } catch {
    return { fallback: 'missing' }
  }
}

export async function resolveBotWorkspaceDirectories(
  store: Pick<Store, 'getSettings'>,
  configuredBotCwdOverride?: string | null
): Promise<BotWorkspaceDirectories> {
  const botHome = await ensureBotHomeDirectory()
  // The renderer passes the same value it keyed its directory cache on, so a
  // settings write landing mid-flight cannot pin a stale resolution under the
  // new key. `undefined` keeps the live-settings behaviour for other callers.
  const configured = (
    configuredBotCwdOverride !== undefined
      ? configuredBotCwdOverride
      : store.getSettings().botCwd
  )?.trim() ?? ''
  if (!configured) {
    return { botHome, botCwd: botHome }
  }
  const resolved = await resolveAccessibleDirectory(configured)
  if ('fallback' in resolved) {
    return { botHome, botCwd: botHome, configuredBotCwd: configured, botCwdFallback: resolved.fallback }
  }
  authorizeExternalPath(resolved.path)
  return { botHome, botCwd: resolved.path, configuredBotCwd: configured }
}

export function registerBotWorkspaceHandlers(store: Pick<Store, 'getSettings'>): void {
  let botContext: BotContextStore | undefined
  ipcMain.handle('app:botContext', async (_event, tabId: string, action: BotContextAction) => {
    if (!botContext) {
      const home = await ensureBotHomeDirectory()
      botContext ??= new BotContextStore(home)
    }
    return botContext.run(tabId, action)
  })
  ipcMain.handle('app:getBotWorkspaceDirectories', (_event, configuredBotCwd?: string | null) =>
    resolveBotWorkspaceDirectories(store, configuredBotCwd)
  )
}
