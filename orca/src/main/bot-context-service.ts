import { app, BrowserWindow } from 'electron'
import path from 'node:path'
import {
  BOT_CONTEXT_CHANGED_CHANNEL,
  type BotContext,
  type BotContextAction
} from '../shared/bot-context'
import { BotContextStore } from './bot-context-store'
import { ensureBotHomeTemplates } from './bot-home-templates'
import { authorizeExternalPath } from './ipc/filesystem-auth'

// Kinds that mutate task memory or session bindings; readers re-pull status.
// snapshot/review count: they move lastSnapshotAt and clear conflicts, which the
// header's sync-time pill and warning icon both display.
const BOT_CONTEXT_MUTATING_KINDS = new Set([
  'create',
  'bind',
  'update',
  'link',
  'archive',
  'snapshot',
  'review',
  'write-doc',
  'restore-snapshot'
])

export function getDefaultBotHomePath(): string {
  return path.join(app.getPath('home'), '.orca', 'bot')
}

export async function ensureBotHomeDirectory(): Promise<string> {
  const botHome = getDefaultBotHomePath()
  await ensureBotHomeTemplates(botHome)
  authorizeExternalPath(botHome)
  return botHome
}

let botContextStore: BotContextStore | undefined

export async function getBotContextStore(): Promise<BotContextStore> {
  botContextStore ??= new BotContextStore(await ensureBotHomeDirectory())
  return botContextStore
}

const botContextChangedListeners = new Set<(tabId: string) => void>()

/** Remote clients (paired web, mobile) cannot receive the Electron channel;
 *  runtime RPC streams subscribe here instead. */
export function onBotContextChanged(listener: (tabId: string) => void): () => void {
  botContextChangedListeners.add(listener)
  return () => botContextChangedListeners.delete(listener)
}

export function broadcastBotContextChanged(tabId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(BOT_CONTEXT_CHANGED_CHANNEL, { tabId })
    }
  }
  for (const listener of botContextChangedListeners) {
    listener(tabId)
  }
}

// Single entry point for renderer IPC and runtime RPC so both share one
// serialized BotContextStore writer and every mutation reaches the header.
export async function runBotContextAction(
  tabId: string,
  action: BotContextAction
): Promise<BotContext> {
  const store = await getBotContextStore()
  const result = await store.run(tabId, action)
  // Conflicts and duplicate candidates changed nothing readers must re-pull.
  const mutated =
    BOT_CONTEXT_MUTATING_KINDS.has(action.kind) &&
    result.docConflict === undefined &&
    result.duplicateCandidates === undefined
  if (mutated) {
    broadcastBotContextChanged(tabId)
  }
  return result
}

export function resetBotContextStoreForTests(): void {
  botContextStore = undefined
}
