import { app, ipcMain } from 'electron'
import {
  executeAutoEvolveCenterRequest,
  parseAutoEvolveCenterRequest
} from '../auto-evolve-center/service'

// Single channel for the whole center: the request union is small, and one
// entry point keeps the action whitelist in exactly one place.
export function registerAutoEvolveCenterHandlers(): void {
  ipcMain.handle('autoEvolveCenter:request', (_event, request: unknown) => {
    return executeAutoEvolveCenterRequest(
      parseAutoEvolveCenterRequest(request),
      process.env,
      app.getPath('userData')
    )
  })
}
