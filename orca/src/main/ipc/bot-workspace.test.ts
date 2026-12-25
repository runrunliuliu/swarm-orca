import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createGlobalSettingsFixture } from '../../shared/global-settings-test-fixture'

vi.mock('electron', () => ({
  app: { getPath: vi.fn() }
}))

vi.mock('./filesystem-auth', () => ({
  authorizeExternalPath: vi.fn()
}))

const HOME_DIR = mkdtempSync(path.join(tmpdir(), 'orca-bot-workspace-test-'))

import { app } from 'electron'
import {
  ensureBotHomeDirectory,
  getDefaultBotHomePath,
  resolveBotWorkspaceDirectories
} from './bot-workspace'

function storeWithBotCwd(botCwd?: string) {
  return {
    getSettings: () => createGlobalSettingsFixture(botCwd === undefined ? {} : { botCwd })
  }
}

describe('bot-workspace', () => {
  beforeAll(() => {
    vi.mocked(app.getPath).mockReturnValue(HOME_DIR)
    expect(app.getPath('home')).toBe(HOME_DIR)
  })

  it('creates ~/.orca/bot and seeds AGENTS.md/PROFILE.md templates once', async () => {
    const botHome = await ensureBotHomeDirectory()
    expect(botHome).toBe(getDefaultBotHomePath())
    expect(path.dirname(botHome)).toBe(path.join(HOME_DIR, '.orca'))

    const agentsPath = path.join(botHome, 'AGENTS.md')
    const profilePath = path.join(botHome, 'PROFILE.md')
    expect(readFileSync(agentsPath, 'utf8')).toContain('BOT agent rules')
    expect(readFileSync(profilePath, 'utf8')).toContain('BOT profile')

    // First-run wins: user edits are never overwritten by a later resolution.
    writeFileSync(agentsPath, 'user edited rules', 'utf8')
    await ensureBotHomeDirectory()
    expect(readFileSync(agentsPath, 'utf8')).toBe('user edited rules')
    // PROFILE.md was untouched by the user edit, so it still exists.
    expect(readFileSync(profilePath, 'utf8')).toContain('BOT profile')
  })

  it('defaults botCwd to botHome when no botCwd is configured', async () => {
    const directories = await resolveBotWorkspaceDirectories(storeWithBotCwd())
    expect(directories.botHome).toBe(getDefaultBotHomePath())
    expect(directories.botCwd).toBe(directories.botHome)
    expect(directories.botCwdFallback ?? null).toBeNull()
  })

  it('uses a configured existing directory as botCwd while botHome stays private', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'orca-bot-cwd-'))
    const directories = await resolveBotWorkspaceDirectories(storeWithBotCwd(projectDir))
    expect(directories.botCwd).toBe(realpathSync(projectDir))
    expect(directories.botHome).toBe(getDefaultBotHomePath())
    expect(directories.configuredBotCwd).toBe(projectDir)
    expect(directories.botCwdFallback ?? null).toBeNull()
  })

  it('falls back to botHome and reports the reason when botCwd is missing', async () => {
    const missing = path.join(HOME_DIR, 'does-not-exist')
    const directories = await resolveBotWorkspaceDirectories(storeWithBotCwd(missing))
    expect(directories.botCwd).toBe(directories.botHome)
    expect(directories.configuredBotCwd).toBe(missing)
    expect(directories.botCwdFallback).toBe('missing')
  })

  it('reports not-directory when botCwd points at a file', async () => {
    const filePath = path.join(HOME_DIR, 'a-file')
    await writeFile(filePath, 'x', 'utf8')
    const directories = await resolveBotWorkspaceDirectories(storeWithBotCwd(filePath))
    expect(directories.botCwd).toBe(directories.botHome)
    expect(directories.botCwdFallback).toBe('not-directory')
  })

  it('prefers the caller-supplied botCwd over live settings so the cache key cannot go stale', async () => {
    const settingsDir = mkdtempSync(path.join(tmpdir(), 'orca-bot-settings-'))
    const callerDir = mkdtempSync(path.join(tmpdir(), 'orca-bot-caller-'))
    // Settings still say settingsDir, but the caller asks for callerDir — the
    // resolution must match the value the renderer keyed its cache on.
    const directories = await resolveBotWorkspaceDirectories(
      storeWithBotCwd(settingsDir),
      callerDir
    )
    expect(directories.botCwd).toBe(realpathSync(callerDir))
    expect(directories.configuredBotCwd).toBe(callerDir)
  })

  it('expands ~ in a configured botCwd against the user home', async () => {
    const relative = path.join('.orca', 'bot-cwd-relative')
    const absolute = path.join(HOME_DIR, relative)
    await mkdir(absolute, { recursive: true })
    const directories = await resolveBotWorkspaceDirectories(
      storeWithBotCwd(`~/${relative.split(path.sep).join('/')}`)
    )
    expect(directories.botCwd).toBe(realpathSync(absolute))
  })
})
