import { mkdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import type { BotWorkspaceDirectories } from '../../shared/ui-chrome-types'
import type { Store } from '../persistence'
import { authorizeExternalPath } from './filesystem-auth'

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
  await mkdir(botHome, { recursive: true })
  authorizeExternalPath(botHome)
  return botHome
}

async function resolveAccessibleDirectory(input: string): Promise<string | null> {
  try {
    const resolved = resolveLocalDirectoryInput(input)
    const info = await stat(resolved)
    if (!info.isDirectory()) {
      return null
    }
    return path.resolve(await realpath(resolved))
  } catch {
    return null
  }
}

export async function resolveBotWorkspaceDirectories(
  store: Pick<Store, 'getSettings'>
): Promise<BotWorkspaceDirectories> {
  const botHome = await ensureBotHomeDirectory()
  const configured = store.getSettings().botCwd?.trim() ?? ''
  if (!configured) {
    return { botHome, botCwd: botHome }
  }
  const botCwd = await resolveAccessibleDirectory(configured)
  if (!botCwd) {
    return { botHome, botCwd: botHome }
  }
  authorizeExternalPath(botCwd)
  return { botHome, botCwd }
}
