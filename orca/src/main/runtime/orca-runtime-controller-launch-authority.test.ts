import { createHash } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makePaneKey } from '../../shared/stable-pane-id'
import { OrcaRuntimeService } from './orca-runtime'
import { OrchestrationDb } from './orchestration/db'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'
import type { ControllerLaunchRegistration } from '../../shared/controller-launch'
import { CONTROLLER_LAUNCH_RUNTIME_CAPABILITY } from '../../shared/controller-launch'
import { RUNTIME_CAPABILITIES } from '../../shared/protocol-version'
import { setRuntimeDesktopSurface } from './runtime-desktop-surface'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp'), isPackaged: false },
  BrowserWindow: { fromId: vi.fn(() => null) },
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  webContents: { fromId: vi.fn(() => null) }
}))

const TAB_ID = '11111111-1111-4111-8111-111111111111'
const LEAF_ID = '22222222-2222-4222-8222-222222222222'
const PANE_KEY = makePaneKey(TAB_ID, LEAF_ID)
const INCARNATION_ID = 'controller-incarnation-1'
const WORKTREE_ID = 'repo-1::/tmp/controller'
const LAUNCH_TOKEN = 'controller-launch-token-1'

type ControllerResolution = {
  status: 'none' | 'registered' | 'unrecoverable'
  registration?: ControllerLaunchRegistration
}

type RuntimeInternals = {
  ptysById: Map<string, RuntimePtyWorktreeRecord>
  handles: Map<string, unknown>
  issuePtyHandle(pty: RuntimePtyWorktreeRecord): string
  persistControllerLaunchAuthorization(
    pty: RuntimePtyWorktreeRecord | null,
    launchToken: string
  ): void
  resolveControllerLaunchRegistration(pty: RuntimePtyWorktreeRecord): ControllerResolution
  retireControllerLaunchAuthorization(pty: RuntimePtyWorktreeRecord): void
}

function internalsOf(runtime: OrcaRuntimeService): RuntimeInternals {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: characterization of protected identity state, not the public RPC surface.
  return runtime as unknown as RuntimeInternals
}

function launchHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function controllerRuntime(db: OrchestrationDb): OrcaRuntimeService {
  const runtime = new OrcaRuntimeService(null)
  runtime.setOrchestrationDb(db)
  return runtime
}

function registerControllerPty(
  runtime: OrcaRuntimeService,
  ptyId = 'pty-controller',
  incarnationId = INCARNATION_ID,
  worktreeId = WORKTREE_ID
): RuntimePtyWorktreeRecord {
  runtime.registerPty(ptyId, worktreeId, null, {
    tabId: TAB_ID,
    leafId: LEAF_ID,
    incarnationId
  })
  return internalsOf(runtime).ptysById.get(ptyId)!
}

let db: OrchestrationDb
afterEach(() => {
  db.close()
  setRuntimeDesktopSurface(null)
  vi.mocked(BrowserWindow.fromId).mockReturnValue(null)
})

describe('controller launch identity', () => {
  it.each(['desktop', 'headless'] as const)(
    '%s advertises controller launch and recovers the same durable identity',
    (mode) => {
      db = new OrchestrationDb(':memory:')
      const runtime = controllerRuntime(db)
      if (mode === 'desktop') {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this status probe only reads the window liveness method.
        vi.mocked(BrowserWindow.fromId).mockReturnValue({
          isDestroyed: () => false
        } as BrowserWindow)
        setRuntimeDesktopSurface({
          findWindowById: BrowserWindow.fromId,
          showNotification: () => false,
          onIpc: () => {},
          removeIpcListener: () => {}
        })
        runtime.attachWindow(1)
      }
      expect(runtime.getStatus().authoritativeWindowId).toBe(mode === 'desktop' ? 1 : null)
      expect(runtime.getStatus().capabilities?.includes('browser.screencast.v1')).toBe(
        mode === 'desktop'
      )
      expect(CONTROLLER_LAUNCH_RUNTIME_CAPABILITY).toBe('orchestration.controller-launch.v1')
      expect(RUNTIME_CAPABILITIES).toContain(CONTROLLER_LAUNCH_RUNTIME_CAPABILITY)
      expect(runtime.getStatus().capabilities).toContain(CONTROLLER_LAUNCH_RUNTIME_CAPABILITY)
      const pty = registerControllerPty(runtime)
      internalsOf(runtime).persistControllerLaunchAuthorization(pty, LAUNCH_TOKEN)
      const restarted = controllerRuntime(db)
      if (mode === 'desktop') {
        restarted.attachWindow(1)
      }
      const restored = registerControllerPty(restarted)
      const terminalHandle = internalsOf(restarted).issuePtyHandle(restored)
      expect(restarted.getStatus().capabilities).toContain(CONTROLLER_LAUNCH_RUNTIME_CAPABILITY)
      expect(restarted.getOrchestrationLaunchRole(terminalHandle)).toBe('controller')
      expect(
        restarted.verifyOrchestrationCompatibilityCaller(
          { terminalHandle, paneKey: PANE_KEY, launchToken: LAUNCH_TOKEN },
          { currentRuntimeLaunchSufficient: true }
        )
      ).toMatchObject({ launchTokenHash: launchHash(LAUNCH_TOKEN) })
    }
  )

  it('persists only the launch hash with the pane tuple, never the secret', () => {
    db = new OrchestrationDb(':memory:')
    const runtime = controllerRuntime(db)
    const pty = registerControllerPty(runtime)

    internalsOf(runtime).persistControllerLaunchAuthorization(pty, LAUNCH_TOKEN)

    const row = db.db
      .prepare('SELECT * FROM controller_terminal_authorizations WHERE pane_key = ?')
      .get(PANE_KEY)
    expect(row).toMatchObject({
      pane_key: PANE_KEY,
      worktree_id: WORKTREE_ID,
      incarnation_id: INCARNATION_ID,
      launch_token_hash: launchHash(LAUNCH_TOKEN),
      host_scope: JSON.stringify({ kind: 'local', hostId: 'local' })
    })
    expect(JSON.stringify(row)).not.toContain(LAUNCH_TOKEN)
  })

  it('recovers the same identity from durable state alone after a runtime restart', () => {
    db = new OrchestrationDb(':memory:')
    const before = controllerRuntime(db)
    internalsOf(before).persistControllerLaunchAuthorization(
      registerControllerPty(before),
      LAUNCH_TOKEN
    )

    // A restart loses every in-memory launch secret and every agent-hook row: the database is the
    // only carrier, and no hook attester or agent-status snapshot is configured on this runtime.
    const after = controllerRuntime(db)
    const restoredPty = registerControllerPty(after)
    const evidence = {
      terminalHandle: internalsOf(after).issuePtyHandle(restoredPty),
      paneKey: PANE_KEY,
      launchToken: LAUNCH_TOKEN
    }

    expect(internalsOf(after).resolveControllerLaunchRegistration(restoredPty).status).toBe(
      'registered'
    )
    expect(after.getOrchestrationLaunchRole(evidence.terminalHandle)).toBe('controller')
    expect(
      after.verifyOrchestrationCompatibilityCaller(evidence, {
        currentRuntimeLaunchSufficient: true
      })
    ).toMatchObject({
      terminalHandle: evidence.terminalHandle,
      paneKey: PANE_KEY,
      launchTokenHash: launchHash(LAUNCH_TOKEN)
    })
    // The secret itself is still required: the durable row is not a bearer credential.
    expect(
      after.verifyOrchestrationCompatibilityCaller(
        { ...evidence, launchToken: 'not-the-controller-secret' },
        { currentRuntimeLaunchSufficient: true }
      )
    ).toBeNull()
  })

  it('refuses recovery when the live incarnation is not the recorded one', () => {
    db = new OrchestrationDb(':memory:')
    const before = controllerRuntime(db)
    internalsOf(before).persistControllerLaunchAuthorization(
      registerControllerPty(before),
      LAUNCH_TOKEN
    )

    const after = controllerRuntime(db)
    const replacement = registerControllerPty(after, 'pty-controller', 'controller-incarnation-2')
    expect(internalsOf(after).resolveControllerLaunchRegistration(replacement).status).toBe(
      'unrecoverable'
    )
    const handle = internalsOf(after).issuePtyHandle(replacement)
    expect(() => after.assertControllerIdentityRecoverable(handle)).toThrowError(
      expect.objectContaining({ code: 'controller_identity_unrecoverable' })
    )
    // The mismatch names itself instead of reading as "not the Coordinator".
    expect(() =>
      after.verifyOrchestrationCompatibilityCaller(
        { terminalHandle: handle, paneKey: PANE_KEY, launchToken: LAUNCH_TOKEN },
        { currentRuntimeLaunchSufficient: true }
      )
    ).toThrowError(expect.objectContaining({ code: 'controller_identity_unrecoverable' }))
  })

  it('refuses recovery when the pane moved to another worktree', () => {
    db = new OrchestrationDb(':memory:')
    const before = controllerRuntime(db)
    internalsOf(before).persistControllerLaunchAuthorization(
      registerControllerPty(before),
      LAUNCH_TOKEN
    )

    const after = controllerRuntime(db)
    const moved = registerControllerPty(
      after,
      'pty-controller',
      INCARNATION_ID,
      'repo-1::/tmp/other-worktree'
    )
    expect(internalsOf(after).resolveControllerLaunchRegistration(moved).status).toBe(
      'unrecoverable'
    )
  })

  it('treats a plain terminal with no registration as an ordinary caller', () => {
    db = new OrchestrationDb(':memory:')
    const runtime = controllerRuntime(db)
    const pty = registerControllerPty(runtime)

    expect(internalsOf(runtime).resolveControllerLaunchRegistration(pty).status).toBe('none')
    expect(runtime.getOrchestrationLaunchRole(internalsOf(runtime).issuePtyHandle(pty))).toBe(
      'coordinator'
    )
  })

  it('retires only the registration that belongs to the exiting incarnation', () => {
    db = new OrchestrationDb(':memory:')
    const runtime = controllerRuntime(db)
    const first = registerControllerPty(runtime)

    internalsOf(runtime).persistControllerLaunchAuthorization(first, LAUNCH_TOKEN)
    // A replacement terminal on the same pane has already registered its own identity.
    const replacement = registerControllerPty(
      runtime,
      'pty-controller-2',
      'controller-incarnation-2'
    )
    internalsOf(runtime).persistControllerLaunchAuthorization(replacement, 'controller-token-2')

    internalsOf(runtime).retireControllerLaunchAuthorization(first)
    expect(db.readControllerLaunchRegistration(PANE_KEY)).toMatchObject({
      incarnationId: 'controller-incarnation-2',
      launchTokenHash: launchHash('controller-token-2')
    })

    internalsOf(runtime).retireControllerLaunchAuthorization(replacement)
    expect(db.readControllerLaunchRegistration(PANE_KEY)).toBeNull()
  })

  it('removes the durable authorization on exit before a restarted runtime has resolved it', async () => {
    db = new OrchestrationDb(':memory:')
    const before = controllerRuntime(db)
    internalsOf(before).persistControllerLaunchAuthorization(
      registerControllerPty(before),
      LAUNCH_TOKEN
    )

    const after = controllerRuntime(db)
    const restored = registerControllerPty(after)
    await after.onPtyExit(restored.ptyId, 0, INCARNATION_ID)
    expect(db.readControllerLaunchRegistration(PANE_KEY)).toBeNull()

    const replacement = registerControllerPty(after, 'ordinary-pty', 'ordinary-incarnation')
    const handle = internalsOf(after).issuePtyHandle(replacement)
    expect(() => after.assertControllerIdentityRecoverable(handle)).not.toThrow()
    expect(after.getOrchestrationLaunchRole(handle)).toBe('coordinator')
  })

  it('preserves a replacement registration when an unresolved old incarnation exits', async () => {
    db = new OrchestrationDb(':memory:')
    const before = controllerRuntime(db)
    internalsOf(before).persistControllerLaunchAuthorization(
      registerControllerPty(before),
      LAUNCH_TOKEN
    )
    const after = controllerRuntime(db)
    const restored = registerControllerPty(after)
    db.recordControllerLaunchRegistration({
      paneKey: PANE_KEY,
      worktreeId: WORKTREE_ID,
      incarnationId: 'new-incarnation',
      launchTokenHash: launchHash('new-token'),
      hostScope: { kind: 'local', hostId: 'local' }
    })
    await after.onPtyExit(restored.ptyId, 0, INCARNATION_ID)
    expect(db.readControllerLaunchRegistration(PANE_KEY)).toMatchObject({
      incarnationId: 'new-incarnation',
      launchTokenHash: launchHash('new-token')
    })
  })
})
