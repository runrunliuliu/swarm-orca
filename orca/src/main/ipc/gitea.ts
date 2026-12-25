import { ipcMain } from 'electron'
import type { Store } from '../persistence'
import {
  connectGitea,
  disconnectGitea,
  getGiteaConnectionStatus,
  type GiteaConnectArgs,
  type GiteaConnectResult,
  type GiteaConnectionStatus
} from '../gitea/credential-connection'
import { _resetPreflightCache } from './preflight'
import { registerGiteaPullRequestHandlers } from './gitea-pull-request-handlers'
import { registerGiteaIssueHandlers } from './gitea-issue-handlers'

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function normalizeConnectInput(value: unknown): GiteaConnectArgs | null {
  if (!value || typeof value !== 'object') {
    return null
  }
  const raw = value as Record<string, unknown>
  if (typeof raw.token !== 'string') {
    return null
  }
  return {
    token: raw.token,
    baseUrl: optionalString(raw.baseUrl)
  }
}

export function registerGiteaHandlers(store: Store): void {
  ipcMain.handle('gitea:connect', async (_event, args: unknown): Promise<GiteaConnectResult> => {
    const input = normalizeConnectInput(args)
    if (!input) {
      return { ok: false, error: 'Invalid Gitea credentials' }
    }
    const result = await connectGitea(input)
    if (result.ok) {
      // Preflight caches source-control status per session; reset so the card
      // reflects the new connection without a relaunch.
      _resetPreflightCache()
    }
    return result
  })

  ipcMain.handle('gitea:disconnect', async (): Promise<void> => {
    disconnectGitea()
    _resetPreflightCache()
  })

  ipcMain.handle('gitea:status', async (): Promise<GiteaConnectionStatus> => {
    return getGiteaConnectionStatus()
  })

  registerGiteaPullRequestHandlers(store)
  registerGiteaIssueHandlers(store)
}
