import { app, ipcMain } from 'electron'
import {
  executeAutoEvolveCenterRequest,
  parseAutoEvolveCenterRequest,
  type AutoEvolveCenterRuntimeContext
} from '../auto-evolve-center/service'
import {
  executeAutoEvolveLiveRequest,
  parseAutoEvolveLiveRequest
} from '../auto-evolve-center/live-config'

// Single channel for the whole center: the request union is small, and one
// entry point keeps the action whitelist in exactly one place.
export function registerAutoEvolveCenterHandlers(
  runtime?: AutoEvolveCenterRuntimeContext
): void {
  ipcMain.handle('autoEvolveCenter:request', (_event, request: unknown) => {
    return executeAutoEvolveCenterRequest(
      parseAutoEvolveCenterRequest(request),
      process.env,
      app.getPath('userData'),
      runtime
    )
  })
  ipcMain.handle('autoEvolveCenter:live', (_event, request: unknown) => {
    return executeAutoEvolveLiveRequest(
      parseAutoEvolveLiveRequest(request),
      process.env,
      app.getPath('userData')
    )
  })
}
