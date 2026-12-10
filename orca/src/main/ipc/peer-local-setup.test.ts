import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PeerComposeHostPolicySchema } from '../../shared/peer-compose'
import { PeerSchedulerPolicyFileSchema } from '../runtime/rpc/methods/orchestration/peer/peer-policy'
import {
  loadPeerComposeHostPolicy,
  sha256Text
} from '../runtime/rpc/methods/orchestration/peer-compose/peer-compose-policy'
import type { Store } from '../persistence'
import { registerPeerLocalSetup } from './peer-local-setup'

const hoisted = vi.hoisted(() => ({ home: '', handlers: new Map<string, unknown>() }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: unknown) => {
      hoisted.handlers.set(channel, handler)
    }
  },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) }
}))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => hoisted.home }
})

// The save path is what this test covers; repository facts and the same-process refusals live in
// their own modules.
vi.mock('../runtime/runtime-host-repo-facts', () => ({
  readHostRepoFacts: vi.fn(async () => null)
}))

const MODEL = 'deepseek/deepseek-flash'
const roots: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  hoisted.handlers.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-local-setup-'))
  roots.push(root)
  return root
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim()
}

function initRepo(path: string): string {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q')
  git(path, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base')
  return git(path, 'rev-parse', 'HEAD')
}

// The handler refuses on Windows by design (it pins /usr/bin/env), so this suite is POSIX-only.
describe.skipIf(process.platform === 'win32')('local Peer setup policy', () => {
  let root: string
  let home: string
  let artifact: string
  let archive: string
  let repos: { id: string; displayName: string; path: string; kind: string }[]

  beforeEach(() => {
    repos = []
    root = tempDir()
    home = join(root, 'home')
    artifact = join(root, 'artifact')
    archive = join(root, 'archive')
    for (const directory of [home, artifact, archive]) mkdirSync(directory, { recursive: true })
    hoisted.home = home
    // The installer's default layout: <artifact-root>/current/code. The Runner on this host speaks
    // the native transport, which is what local setup requires before it offers the form.
    const code = join(artifact, 'current', 'code')
    mkdirSync(code, { recursive: true })
    writeFileSync(
      join(code, 'peer_runner.py'),
      'parser.add_argument("--native-control-plane", action="store_true")\n'
    )
    writeFileSync(
      join(code, 'worker-model-profiles.json'),
      JSON.stringify({ schema_version: 1, profiles: { [MODEL]: { agent: 'pi' } } })
    )
    vi.stubEnv('SWARM_ARTIFACT_ROOT', artifact)
    vi.stubEnv('SWARM_POINTER', '')
    vi.stubEnv('PEER_COMPOSE_HOST_POLICY', '')
    vi.stubEnv('SWARM_WORKER_PROFILES', '')
    vi.stubEnv('PEER_TRIAL_ARCHIVE_DIR', '')
    registerPeerLocalSetup({
      getSettings: () => ({}),
      getRepos: () => repos
    } as unknown as Store)
  })

  function save(input: Record<string, unknown>): Promise<boolean> {
    const handler = hoisted.handlers.get('settings:peer-local-save') as (
      event: unknown,
      body: unknown
    ) => Promise<boolean>
    return handler({}, input)
  }

  function baseInput(): Record<string, unknown> {
    return {
      revision: null,
      archiveRoot: archive,
      model: MODEL,
      peers: 2,
      minutes: 60,
      submissions: 4,
      repoId: '',
      scaffoldSha: ''
    }
  }

  it('writes a policy, a pinned native scheduler, and reads back through the host loader', async () => {
    expect(await save(baseInput())).toBe(true)
    const policyPath = join(home, '.config', 'swarm', 'peer-compose-host-v1.json')
    const policy = PeerComposeHostPolicySchema.parse(
      JSON.parse(readFileSync(policyPath, 'utf8'))
    )
    expect(policy.policyId).toBe('orca-local-peer')
    expect(policy.repos).toEqual([])
    // The save records the real path, so a symlinked temp root is not compared literally.
    expect(policy.archiveRoot).toBe(realpathSync(archive))
    expect(statSync(policyPath).mode & 0o777).toBe(0o600)

    const ref = policy.schedulerPolicies[0]!
    const schedulerText = readFileSync(ref.path, 'utf8')
    expect(sha256Text(schedulerText)).toBe(ref.sha256)
    const scheduler = PeerSchedulerPolicyFileSchema.parse(JSON.parse(schedulerText))
    expect(scheduler.peerTrialScheduler.inputSchema).toBe(2)
    expect(scheduler.controlPlane).toEqual({ transport: 'orca-cli' })

    // The loader the host itself uses must accept the bytes this save wrote; a policy that only
    // parses in the writer would still show up as "no policy" on the compose page.
    const loaded = loadPeerComposeHostPolicy({
      env: { PEER_COMPOSE_HOST_POLICY: policyPath },
      readFile: (path) => readFileSync(path, 'utf8')
    })
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.scheduler.inputSchema).toBe(2)
    expect(loaded.scheduler.policy.controlPlane).toEqual({ transport: 'orca-cli' })
  })

  it('adds a chosen repository with its reachable starting commit', async () => {
    const repoPath = join(root, 'repo')
    const head = initRepo(repoPath)
    repos = [{ id: 'repo-1', displayName: 'Repo', path: repoPath, kind: 'git' }]
    expect(await save({ ...baseInput(), repoId: 'repo-1', scaffoldSha: head })).toBe(true)
    const policyPath = join(home, '.config', 'swarm', 'peer-compose-host-v1.json')
    const policy = PeerComposeHostPolicySchema.parse(
      JSON.parse(readFileSync(policyPath, 'utf8'))
    )
    expect(policy.repos).toEqual([{ repoId: 'repo-1', scaffoldSha: head }])
    const loaded = loadPeerComposeHostPolicy({
      env: { PEER_COMPOSE_HOST_POLICY: policyPath },
      readFile: (path) => readFileSync(path, 'utf8')
    })
    expect(loaded.ok).toBe(true)
  })
})
