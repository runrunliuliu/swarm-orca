import { app, BrowserWindow, ipcMain } from 'electron'
import { BOT_BRIEFING_CHANGED_CHANNEL, type BotBriefing } from '../../shared/bot-briefing-types'
import type { Store } from '../persistence'
import { getDefaultBotHomePath } from '../bot-context-service'
import { getInstalledAgentQuotaRoutingService } from '../quota-routing/service'
import { getAutoEvolveCenterBriefingSnapshot } from './auto-evolve-center'
import { BotBriefingService } from '../bot-briefing-service'

let briefingService: BotBriefingService | null = null

const botBriefingChangedListeners = new Set<(event: { generatedAt: number; date: string }) => void>()

/** Remote clients (paired web, mobile) subscribe via the runtime RPC stream;
 *  the Electron channel only reaches desktop windows. */
export function onBotBriefingChanged(
  listener: (event: { generatedAt: number; date: string }) => void
): () => void {
  botBriefingChangedListeners.add(listener)
  return () => botBriefingChangedListeners.delete(listener)
}

function broadcastBriefingChanged(event: { generatedAt: number; date: string }): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(BOT_BRIEFING_CHANGED_CHANNEL, event)
    }
  }
  for (const listener of botBriefingChangedListeners) {
    listener(event)
  }
}

export function getBotBriefingService(): BotBriefingService | null {
  return briefingService
}

export function registerBotBriefingHandlers(store: Pick<Store, 'getSettings' | 'getAllWorktreeMeta'>): void {
  briefingService = new BotBriefingService({
    getWorktreeMetas: () => store.getAllWorktreeMeta(),
    getSettings: () => store.getSettings(),
    botHome: getDefaultBotHomePath(),
    getAutoEvolveSnapshot: getAutoEvolveCenterBriefingSnapshot,
    getQuotaStatus: async () => {
      const service = getInstalledAgentQuotaRoutingService()
      return service ? service.getStatus() : null
    },
    onChanged: broadcastBriefingChanged
  })
  briefingService.start()
  app.once('will-quit', () => briefingService?.stop())

  ipcMain.removeHandler('app:botBriefingGet')
  ipcMain.handle('app:botBriefingGet', async (): Promise<BotBriefing | null> => {
    return briefingService?.getLatest() ?? null
  })

  ipcMain.removeHandler('app:botBriefingRefresh')
  ipcMain.handle('app:botBriefingRefresh', async (): Promise<BotBriefing> => {
    if (!briefingService) {
      throw new Error('bot briefing service unavailable')
    }
    return briefingService.generate()
  })
}

/** Test hook: swap the installed service without touching ipcMain. */
export function setBotBriefingServiceForTests(service: BotBriefingService | null): void {
  briefingService = service
}
