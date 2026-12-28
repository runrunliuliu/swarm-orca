/**
 * Native evidence for the locator half of #171, isolated from any live runtime.
 *
 * The supervisor's job is to hand a child the same runtime the launch came from. Asserting the
 * `spawn` spec's env object says what the bridge *built*; it does not say what the CLI *resolves*.
 * This file closes that gap without a trial and without touching this host's runtime:
 *
 * - the CLI's own modules (`src/cli/runtime/metadata.ts` for `getDefaultUserDataPath`/`readMetadata`,
 *   `src/cli/runtime/transport.ts` for `sendRequest`) are bundled by the repo's own build tool and
 *   executed in a **real child process**, so resolution is the CLI's code, not a reimplementation;
 * - the child is started by the real `launchPeerScheduler` with a policy that supplies **no** locator
 *   env, and the host runs on a non-default data root;
 * - the runtime it resolves is a fixture: a metadata file plus a unix-socket stub owned by this test,
 *   whose recorded frame carries the *metadata* token and never the control-plane bearer;
 * - removing the locator makes the same child resolve an empty default root and fail
 *   `runtime_unavailable`, with no connection reaching any socket at all.
 *
 * What this still is not: a run of the packaged `orca` binary (this checkout has no build output and
 * a test must not produce one), so the binary-level acceptance remains open — see the delivery
 * report, not this file.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerTrialSchedulerPolicy } from '../../../../../../shared/peer-trial'
import {
  ensurePeerTrialStateDir,
  launchPeerScheduler,
  writePeerTrialPlanFile
} from './peer-supervisor'
import { peerPlanFixture } from './peer-bridge.test-fixture'

const CLI_RUNTIME_DIR = fileURLToPath(
  new URL('../../../../../../../src/cli/runtime', import.meta.url)
)

const FIXTURE_RUNTIME_ID = 'rt-fixture-7c1'
const FIXTURE_RUNTIME_TOKEN = 'fixture-runtime-token-not-a-control-plane-credential'
const BEARER_SECRET = 'control-plane-bearer-that-must-not-reach-the-cli'

/**
 * Runs the CLI's real resolver, metadata reader and transport, then records what it observed.
 *
 * Why a file instead of stdout: the supervisor's log is a bounded diagnostic the bridge reads back;
 * a test assertion deserves the whole fact, including which directory the CLI resolved.
 */
const DRIVER = `
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDefaultUserDataPath, readMetadata } from './cli-metadata.mjs'
import { sendRequest } from './cli-transport.mjs'

const argv = process.argv.slice(2)
const stateDir = argv[argv.indexOf('--state-dir') + 1]
const result = { ok: false, userDataPath: null, runtimeId: null, response: null, error: null }
try {
  result.userDataPath = getDefaultUserDataPath()
  const metadata = readMetadata(result.userDataPath)
  result.runtimeId = metadata.runtimeId
  const response = await sendRequest(metadata, 'orchestration.taskList', {}, 5000)
  result.response = { ok: response.ok }
  result.ok = true
} catch (error) {
  result.error = { code: error?.code ?? null, message: String(error?.message ?? error) }
}
result.env = { ...process.env }
writeFileSync(join(stateDir, 'cli-result.json'), JSON.stringify(result, null, 2))
`

type Fixture = {
  root: string
  userData: string
  emptyConfigHome: string
  stateDir: string
  planPath: string
  bearerFile: string
  socketPath: string
  driverPath: string
  cleanup: () => void
}

const cleanups: (() => void)[] = []
const bundleCleanups: (() => void)[] = []
let bundles: { metadata: string; transport: string } | null = null

afterEach(() => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

afterAll(() => {
  for (const cleanup of bundleCleanups.splice(0)) {
    cleanup()
  }
})

async function bundleCli(): Promise<{ metadata: string; transport: string }> {
  if (bundles) {
    return bundles
  }
  const outDir = mkdtempSync(join(tmpdir(), 'orca-peer-cli-bundle-'))
  bundleCleanups.push(() => rmSync(outDir, { recursive: true, force: true }))
  const metadata = join(outDir, 'cli-metadata.mjs')
  const transport = join(outDir, 'cli-transport.mjs')
  await Promise.all(
    [
      { entry: 'metadata.ts', outfile: metadata },
      { entry: 'transport.ts', outfile: transport }
    ].map(({ entry, outfile }) =>
      build({
        entryPoints: [join(CLI_RUNTIME_DIR, entry)],
        bundle: true,
        platform: 'node',
        format: 'esm',
        logLevel: 'silent',
        outfile
      })
    )
  )
  bundles = { metadata, transport }
  return bundles
}

function fixture(driverPath: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-locator-'))
  const workingDir = join(root, 'work')
  const userData = join(root, 'custom-config', 'orca-dev')
  const emptyConfigHome = join(root, 'empty-config')
  mkdirSync(workingDir)
  mkdirSync(userData, { recursive: true })
  mkdirSync(emptyConfigHome)
  const socketPath = join(root, 'runtime.sock')
  writeFileSync(
    join(userData, 'orca-runtime.json'),
    `${JSON.stringify({
      runtimeId: FIXTURE_RUNTIME_ID,
      pid: process.pid,
      transports: [{ kind: 'unix', endpoint: socketPath }],
      authToken: FIXTURE_RUNTIME_TOKEN,
      startedAt: Date.now()
    })}\n`
  )
  const bearerFile = join(root, 'bearer')
  writeFileSync(bearerFile, BEARER_SECRET, { mode: 0o600 })
  const stateDir = ensurePeerTrialStateDir(workingDir)
  const planPath = writePeerTrialPlanFile(stateDir, peerPlanFixture())
  const files: Fixture = {
    root,
    userData,
    emptyConfigHome,
    stateDir,
    planPath,
    bearerFile,
    socketPath,
    driverPath,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
  cleanups.push(files.cleanup)
  return files
}

/** The fixture runtime: one newline-framed JSON-RPC answer, and a record of what arrived. */
function runtimeStub(socketPath: string): Promise<{ server: Server; frames: () => unknown[] }> {
  const frames: unknown[] = []
  const server = createServer((socket: Socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) {
        return
      }
      const frame = JSON.parse(buffer.slice(0, newline)) as { id: string }
      frames.push(frame)
      socket.end(
        `${JSON.stringify({
          id: frame.id,
          ok: true,
          result: { tasks: [] },
          _meta: { runtimeId: FIXTURE_RUNTIME_ID }
        })}\n`
      )
    })
    socket.on('error', () => {})
  })
  return new Promise((resolve) => {
    server.listen(socketPath, () => {
      cleanups.push(() => server.close())
      resolve({ server, frames: () => frames })
    })
  })
}

function policy(fixtureFiles: Fixture, driverPath: string): PeerTrialSchedulerPolicy {
  return {
    schemaVersion: 1,
    // Why no `env`: the whole point is that a deployment does not have to hand-copy the locators
    // into a content-pinned policy file any more.
    peerTrialScheduler: { command: process.execPath, args: [driverPath] },
    controlPlane: { url: 'http://127.0.0.1:9', bearerFile: fixtureFiles.bearerFile }
  }
}

async function waitForResult(stateDir: string): Promise<Record<string, unknown>> {
  const path = join(stateDir, 'cli-result.json')
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    } catch {
      if (Date.now() > deadline) {
        throw new Error(`the CLI driver wrote no result at ${path}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
}

async function writeDriver(): Promise<string> {
  const cli = await bundleCli()
  const dir = mkdtempSync(join(tmpdir(), 'orca-peer-cli-driver-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const driverPath = join(dir, 'cli-driver.mjs')
  const source = DRIVER.replace('./cli-metadata.mjs', cli.metadata).replace(
    './cli-transport.mjs',
    cli.transport
  )
  writeFileSync(driverPath, source)
  return driverPath
}

function launched(files: Fixture, userDataPath: string | null) {
  return launchPeerScheduler({
    launchId: 'peertrial_locator',
    workingDir: join(files.stateDir, '..'),
    planPath: files.planPath,
    planSha256: 'f'.repeat(64),
    archiveRoot: join(files.root, 'archive'),
    policy: policy(files, files.driverPath),
    seams: { resolveUserDataPath: () => userDataPath }
  })
}

describe('scheduler runtime locators (native)', () => {
  it('lets the CLI resolve a non-default runtime root the policy never names', async () => {
    const driverPath = await writeDriver()
    const files = fixture(driverPath)
    const stub = await runtimeStub(files.socketPath)
    vi.stubEnv('XDG_CONFIG_HOME', join(files.root, 'custom-config'))
    vi.stubEnv('ORCA_USER_DATA', join(files.root, 'custom-data'))
    vi.stubEnv('ORCA_USER_DATA_PATH', '')
    vi.stubEnv('HOME', join(files.root, 'home'))

    launched(files, files.userData)
    const result = await waitForResult(files.stateDir)

    // The CLI resolved the host's own data root, not the platform default under XDG_CONFIG_HOME.
    expect(result.userDataPath).toBe(files.userData)
    expect(result.runtimeId).toBe(FIXTURE_RUNTIME_ID)
    expect(result.ok).toBe(true)
    // The frame the CLI's transport sent carries the runtime's own metadata token...
    const frames = stub.frames()
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      authToken: FIXTURE_RUNTIME_TOKEN,
      method: 'orchestration.taskList'
    })
    // ...and neither the request nor the child's environment carries the control-plane bearer.
    expect(JSON.stringify(frames)).not.toContain(BEARER_SECRET)
    expect(JSON.stringify(result.env)).not.toContain(BEARER_SECRET)
  }, 30_000)

  it('fails visibly, and reaches nothing, when the host names no locator', async () => {
    const driverPath = await writeDriver()
    const files = fixture(driverPath)
    const stub = await runtimeStub(files.socketPath)
    vi.stubEnv('XDG_CONFIG_HOME', files.emptyConfigHome)
    vi.stubEnv('ORCA_USER_DATA', '')
    vi.stubEnv('ORCA_USER_DATA_PATH', '')
    const homeDir = join(files.root, 'home')
    vi.stubEnv('HOME', homeDir)

    launched(files, null)
    const result = await waitForResult(files.stateDir)

    // The CLI fell back to the platform default, found no metadata there, and said so by name:
    // this is the `runtime_unavailable` exit the issue was about, before any trial effect.
    expect(result.ok).toBe(false)
    // Why per-platform: getDefaultUserDataPath mirrors Electron's userData root — XDG on
    // Linux, ~/Library/Application Support on macOS, %APPDATA% on Windows (which the
    // supervisor's env allowlist never forwards, so the CLI refuses before resolving one).
    const expectedUserDataPath =
      process.platform === 'darwin'
        ? join(homeDir, 'Library', 'Application Support', 'orca')
        : process.platform === 'win32'
          ? null
          : join(files.emptyConfigHome, 'orca')
    expect(result.userDataPath).toBe(expectedUserDataPath)
    expect(result.error).toMatchObject({ code: 'runtime_unavailable' })
    const errorMessage = String((result.error as { message: string }).message)
    if (expectedUserDataPath === null) {
      expect(errorMessage).toContain('APPDATA')
    } else {
      expect(errorMessage).toContain(expectedUserDataPath)
    }
    // Why zero frames: a failure has to be a local refusal, not a quiet call into some other
    // runtime — the fixture socket stays silent and the real one is never addressed.
    expect(stub.frames()).toHaveLength(0)
  }, 30_000)
})
