import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  env: { dev: false, packaged: true },
  resolve: vi.fn(),
  ensure: vi.fn(),
  shouldInstallManagedHooks: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mocks.env.packaged
    }
  }
}))
vi.mock('@electron-toolkit/utils', () => ({
  is: {
    get dev(): boolean {
      return mocks.env.dev
    }
  }
}))
vi.mock('./configure-process', () => ({
  shouldInstallManagedHooks: mocks.shouldInstallManagedHooks
}))
vi.mock('../agent-hooks/spawn-managed-hook-install', () => ({
  resolveSpawnManagedHookTarget: mocks.resolve,
  ensureSpawnManagedAgentHooks: mocks.ensure
}))

import { prepareManagedAgentHooksForLaunch } from './agent-hook-launch-preparation'

const REQUEST = {
  launchAgent: 'codebuddy',
  connectionId: undefined,
  wslDistro: null,
  isAdoptedPane: false,
  settings: null
}

describe('managed hooks before a local launch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.env.dev = false
    mocks.env.packaged = true
    mocks.shouldInstallManagedHooks.mockReturnValue(true)
    mocks.resolve.mockReturnValue('codebuddy')
    mocks.ensure.mockResolvedValue(null)
  })

  it('installs the launch agent with the packaged shell PATH', async () => {
    await prepareManagedAgentHooksForLaunch(REQUEST)

    expect(mocks.resolve).toHaveBeenCalledWith({ ...REQUEST, installEnabled: true })
    expect(mocks.ensure).toHaveBeenCalledExactlyOnceWith(null, 'codebuddy', {
      shouldHydrateShellPath: true
    })
  })

  it('probes the inherited PATH only when the build is packaged', async () => {
    mocks.env.packaged = false

    await prepareManagedAgentHooksForLaunch(REQUEST)

    expect(mocks.ensure).toHaveBeenCalledExactlyOnceWith(null, 'codebuddy', {
      shouldHydrateShellPath: false
    })
  })

  it('takes its gate from the same decision startup makes', async () => {
    mocks.env.dev = true
    mocks.shouldInstallManagedHooks.mockReturnValue(false)
    mocks.resolve.mockReturnValue(null)

    await prepareManagedAgentHooksForLaunch(REQUEST)

    expect(mocks.shouldInstallManagedHooks).toHaveBeenCalledWith(true)
    expect(mocks.resolve).toHaveBeenCalledWith({ ...REQUEST, installEnabled: false })
    expect(mocks.ensure).not.toHaveBeenCalled()
  })

  it('never fails a launch because the install failed', async () => {
    mocks.ensure.mockRejectedValue(new Error('EACCES: ~/.codebuddy/settings.json'))

    await expect(prepareManagedAgentHooksForLaunch(REQUEST)).resolves.toBeUndefined()
  })

  it('abandons a preparation that overruns its deadline instead of holding the launch', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.ensure.mockReturnValue(new Promise(() => {}))

    try {
      const launched = prepareManagedAgentHooksForLaunch(REQUEST)
      await vi.advanceTimersByTimeAsync(15_001)
      await expect(launched).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('exceeded 15000ms'))
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })

  it('clears the deadline once preparation finishes first', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      await prepareManagedAgentHooksForLaunch(REQUEST)
      await vi.advanceTimersByTimeAsync(15_001)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })
})
