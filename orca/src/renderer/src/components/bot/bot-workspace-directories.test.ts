import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  loadBotWorkspaceDirectories,
  resetBotWorkspaceDirectoriesCacheForTests,
  resolveBotExecutionDirectory
} from '@/lib/bot-workspace-directories'

afterEach(() => {
  resetBotWorkspaceDirectoriesCacheForTests()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(globalThis, '__ORCA_WEB_CLIENT__')
})

describe('BOT workspace directories', () => {
  it('uses the main-process validated execution directory as authoritative', () => {
    expect(
      resolveBotExecutionDirectory({
        botHome: '/home/me/.orca/bot',
        botCwd: '/validated/project'
      })
    ).toBe('/validated/project')
  })

  it('defaults execution to botHome when main returned an empty botCwd', () => {
    expect(
      resolveBotExecutionDirectory({
        botHome: '/home/me/.orca/bot',
        botCwd: ''
      })
    ).toBe('/home/me/.orca/bot')
  })

  it('keys the directory cache by the configured botCwd setting', async () => {
    const getBotWorkspaceDirectories = vi
      .fn()
      .mockResolvedValueOnce({ botHome: '/home/me/.orca/bot', botCwd: '/work/a' })
      .mockResolvedValueOnce({ botHome: '/home/me/.orca/bot', botCwd: '/work/b' })
    vi.stubGlobal('window', { api: { app: { getBotWorkspaceDirectories } } })

    await expect(loadBotWorkspaceDirectories('/work/a')).resolves.toEqual({
      botHome: '/home/me/.orca/bot',
      botCwd: '/work/a'
    })
    await expect(loadBotWorkspaceDirectories('/work/a')).resolves.toEqual({
      botHome: '/home/me/.orca/bot',
      botCwd: '/work/a'
    })
    expect(getBotWorkspaceDirectories).toHaveBeenCalledTimes(1)
    // The configured value is forwarded so main resolves exactly what the
    // cache key describes, even if settings change while the call is in flight.
    expect(getBotWorkspaceDirectories).toHaveBeenCalledWith('/work/a')

    await expect(loadBotWorkspaceDirectories('/work/b')).resolves.toEqual({
      botHome: '/home/me/.orca/bot',
      botCwd: '/work/b'
    })
    expect(getBotWorkspaceDirectories).toHaveBeenCalledTimes(2)
  })

  it('resolves directories through the preload api on paired web clients', async () => {
    // The web preload implements getBotWorkspaceDirectories via the paired
    // runtime's bot.workspace RPC, so the loader no longer special-cases web.
    Reflect.set(globalThis, '__ORCA_WEB_CLIENT__', true)
    const getBotWorkspaceDirectories = vi
      .fn()
      .mockResolvedValue({ botHome: '/host/.orca/bot', botCwd: '/host/project' })
    vi.stubGlobal('window', { api: { app: { getBotWorkspaceDirectories } } })

    await expect(loadBotWorkspaceDirectories()).resolves.toEqual({
      botHome: '/host/.orca/bot',
      botCwd: '/host/project'
    })
    expect(getBotWorkspaceDirectories).toHaveBeenCalled()
  })
})
