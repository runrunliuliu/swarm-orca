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
  it('prefers configured botCwd over the default BOT home', () => {
    expect(
      resolveBotExecutionDirectory(
        { botHome: '/home/me/.orca/bot', botCwd: '/home/me/.orca/bot' },
        { botCwd: '/work/project' }
      )
    ).toBe('/work/project')
  })

  it('defaults execution to botHome when no botCwd is configured', () => {
    expect(
      resolveBotExecutionDirectory(
        { botHome: '/home/me/.orca/bot', botCwd: '/home/me/.orca/bot' },
        { botCwd: '   ' }
      )
    ).toBe('/home/me/.orca/bot')
  })

  it('loads directories once through the local host API and hides them from paired web clients', async () => {
    const getBotWorkspaceDirectories = vi
      .fn()
      .mockResolvedValue({ botHome: '/home/me/.orca/bot', botCwd: '/work/bot' })
    vi.stubGlobal('window', { api: { app: { getBotWorkspaceDirectories } } })

    await expect(loadBotWorkspaceDirectories()).resolves.toEqual({
      botHome: '/home/me/.orca/bot',
      botCwd: '/work/bot'
    })
    await loadBotWorkspaceDirectories()
    expect(getBotWorkspaceDirectories).toHaveBeenCalledTimes(1)

    resetBotWorkspaceDirectoriesCacheForTests()
    Reflect.set(globalThis, '__ORCA_WEB_CLIENT__', true)
    await expect(loadBotWorkspaceDirectories()).resolves.toEqual({ botHome: '', botCwd: '' })
  })
})
