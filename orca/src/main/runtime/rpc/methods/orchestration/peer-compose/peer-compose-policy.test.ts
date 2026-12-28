import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  PEER_COMPOSE_HOST_POLICY_ENV,
  PeerComposeHostPolicySchema,
  peerComposeRepoScaffolds
} from '../../../../../../shared/peer-compose'
import { loadPeerComposeHostPolicy, sha256Text } from './peer-compose-policy'

/**
 * The three ways a host can have no usable Peer compose policy (issue #185).
 *
 * `peerComposeOptions` reports them as `policy: null` plus a gap, so the renderer can only be as
 * precise as these answers are. This pins that each repair keeps its own location: the missing
 * policy path, the path whose bytes are not JSON, and the first field of the
 * document that failed the schema. Collapsing them into one "policy invalid" would send a human to
 * edit a file that may not exist.
 */

const POLICY_PATH = '/srv/orca/peer-compose-policy.json'

function loadWith(readFile: (path: string) => string, configured = POLICY_PATH) {
  return loadPeerComposeHostPolicy({
    env: configured === '' ? {} : { [PEER_COMPOSE_HOST_POLICY_ENV]: configured },
    readFile
  })
}

describe('Peer compose host policy gaps', () => {
  it('names the missing default path on an unconfigured host', () => {
    const readFile = vi.fn(() => {
      throw new Error('ENOENT')
    })
    const path = join(homedir(), '.config', 'swarm', 'peer-compose-host-v1.json')
    const loaded = loadWith(readFile, '')
    expect(loaded.ok).toBe(false)
    if (loaded.ok) {
      throw new Error('an unconfigured host cannot have a policy')
    }
    expect(readFile).toHaveBeenCalledExactlyOnceWith(path)
    expect(loaded.sourcePath).toBe(path)
    expect(loaded.gaps).toHaveLength(1)
    expect(loaded.gaps[0]).toMatchObject({
      code: 'policy_unconfigured',
      field: PEER_COMPOSE_HOST_POLICY_ENV
    })
    expect(loaded.gaps[0]?.message).toContain(path)
  })

  it('names the configured path when its bytes are not JSON', () => {
    const loaded = loadWith(() => 'not json at all')
    expect(loaded.ok).toBe(false)
    if (loaded.ok) {
      throw new Error('a non-JSON document cannot be a policy')
    }
    expect(loaded.sourcePath).toBe(POLICY_PATH)
    expect(loaded.gaps[0]).toMatchObject({
      code: 'policy_invalid',
      field: 'policy',
      detail: { path: POLICY_PATH }
    })
    expect(loaded.gaps[0]?.message).toContain(POLICY_PATH)
  })

  it('names the first document field the schema refused', () => {
    // Valid JSON, wrong shape: the file exists and is readable, so the repair is inside it.
    const loaded = loadWith(() => JSON.stringify({ schemaVersion: 1 }))
    expect(loaded.ok).toBe(false)
    if (loaded.ok) {
      throw new Error('an incomplete document cannot be a policy')
    }
    expect(loaded.sourcePath).toBe(POLICY_PATH)
    expect(loaded.gaps.length).toBeGreaterThan(0)
    expect(loaded.gaps.every((gap) => gap.code === 'policy_invalid')).toBe(true)
    // A field path, not just a message: this is what tells a human which entry to open.
    expect(loaded.gaps[0]?.field).toBe('policyId')
  })

  it('reports an unreadable override without trying the default policy', () => {
    const readFile = vi.fn(() => {
      throw new Error('EACCES')
    })
    const loaded = loadWith(readFile, `  ${POLICY_PATH}  `)
    expect(readFile).toHaveBeenCalledExactlyOnceWith(POLICY_PATH)
    expect(loaded).toMatchObject({
      ok: false,
      sourcePath: POLICY_PATH,
      gaps: [{ code: 'policy_unconfigured', detail: { path: POLICY_PATH } }]
    })
    if (!loaded.ok) {
      expect(loaded.gaps[0]?.message).toContain('EACCES')
    }
  })

  it('does not read a scheduler pin for a document that already failed its schema', () => {
    // A schema failure must not also try to read pins it cannot trust; the single gap is the answer.
    const reads: string[] = []
    const loaded = loadWith((path) => {
      reads.push(path)
      return JSON.stringify({ schemaVersion: 1 })
    })
    expect(loaded.ok).toBe(false)
    expect(reads).toEqual([POLICY_PATH])
  })
})

/**
 * Issue #188: an approved repo may name only its `repoId`.
 *
 * The two paths are host facts — the registry holds the first, and the second is what
 * `computeWorkspaceRoot` produces there — so a policy that restates them can only drift. What the
 * schema must keep refusing is a *named* value that is not an absolute path: silently treating
 * `"repo"` as relative would put the trial directory at an address nobody approved.
 */
describe('Peer compose repo policy path optionality', () => {
  const schedulerPolicy = { path: '/abs/scheduler-policy.json', sha256: 'a'.repeat(64) }

  function policy(repos: unknown[]): Record<string, unknown> {
    return {
      schemaVersion: 1,
      policyId: 'host-a',
      archiveRoot: '/abs/archive',
      schedulerPolicies: [schedulerPolicy],
      repos,
      presets: [],
      approvedGrants: []
    }
  }

  it('accepts an approved repo that names only the repoId', () => {
    const parsed = PeerComposeHostPolicySchema.safeParse(
      policy([{ repoId: 'repo-a', scaffoldSha: 'b'.repeat(40) }])
    )
    expect(parsed.success).toBe(true)
    if (!parsed.success) {
      return
    }
    return expect(parsed.data.repos[0]).toEqual({
      repoId: 'repo-a',
      scaffoldSha: 'b'.repeat(40)
    })
  })

  it('still keeps scaffoldSha required, because it is an approval and not a derived fact', () => {
    const parsed = PeerComposeHostPolicySchema.safeParse(policy([{ repoId: 'repo-a' }]))
    expect(parsed.success).toBe(false)
  })

  it('still accepts both paths being named, so an existing deployment file keeps parsing', () => {
    const parsed = PeerComposeHostPolicySchema.safeParse(
      policy([
        {
          repoId: 'repo-a',
          repoPath: '/abs/repo',
          workspaceRoot: '/abs/workspaces',
          scaffoldSha: null
        }
      ])
    )
    expect(parsed.success).toBe(true)
  })

  it('refuses a named repoPath that is not absolute', () => {
    const parsed = PeerComposeHostPolicySchema.safeParse(
      policy([{ repoId: 'repo-a', repoPath: 'repo', scaffoldSha: 'b'.repeat(40) }])
    )
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues[0]?.path.join('.')).toBe('repos.0.repoPath')
  })

  it('refuses a named workspaceRoot that is not absolute', () => {
    const parsed = PeerComposeHostPolicySchema.safeParse(
      policy([{ repoId: 'repo-a', workspaceRoot: './workspaces', scaffoldSha: null }])
    )
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues[0]?.path.join('.')).toBe('repos.0.workspaceRoot')
  })
})

/**
 * Issue #190: a repo may register several prepared starting commits.
 *
 * The schema is the first place a broken registration is refused: an empty list, a missing or
 * duplicated default, a duplicate id, or both spellings present. Keeping these at the schema means
 * the composer cannot offer a list that `preparePeerCompose` would have to reinterpret, and a
 * deployment learns at load time instead of at review time.
 */
describe('Peer compose scaffold registration', () => {
  const schedulerPolicy = { path: '/abs/scheduler-policy.json', sha256: 'a'.repeat(64) }

  function policy(repos: unknown[]): Record<string, unknown> {
    return {
      schemaVersion: 1,
      policyId: 'host-a',
      archiveRoot: '/abs/archive',
      schedulerPolicies: [schedulerPolicy],
      repos,
      presets: [],
      approvedGrants: []
    }
  }

  function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      scaffoldId: 's-clean-2026-12',
      label: 'clean · 2026-12',
      sha: 'b'.repeat(40),
      default: true,
      ...overrides
    }
  }

  function parseRepo(repo: Record<string, unknown>) {
    return PeerComposeHostPolicySchema.safeParse(policy([{ repoId: 'repo-a', ...repo }]))
  }

  it('accepts several candidates and keeps sourceBaseSha as provenance', () => {
    const parsed = parseRepo({
      scaffolds: [
        candidate({ sourceBaseSha: 'c'.repeat(40) }),
        candidate({ scaffoldId: 's-clean-2026-11', label: 'clean · 2026-11', sha: 'd'.repeat(40), default: false })
      ]
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) {
      return
    }
    const repo = parsed.data.repos[0]
    expect(repo?.scaffolds?.map((entry) => entry.scaffoldId)).toEqual([
      's-clean-2026-12',
      's-clean-2026-11'
    ])
    expect(repo?.scaffolds?.[0]?.sourceBaseSha).toBe('c'.repeat(40))
  })

  it('refuses an empty scaffolds list', () => {
    const parsed = parseRepo({ scaffolds: [] })
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toContain('repos.0.scaffolds')
  })

  it('refuses zero default candidates', () => {
    const parsed = parseRepo({
      scaffolds: [
        candidate({ default: false }),
        candidate({ scaffoldId: 's-other', sha: 'd'.repeat(40), default: false })
      ]
    })
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues.map((issue) => issue.message).join(' ')).toContain(
      'exactly one scaffold'
    )
  })

  it('refuses more than one default candidate', () => {
    const parsed = parseRepo({
      scaffolds: [
        candidate({ default: true }),
        candidate({ scaffoldId: 's-other', sha: 'd'.repeat(40), default: true })
      ]
    })
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues.map((issue) => issue.message).join(' ')).toContain(
      'exactly one scaffold'
    )
  })

  it('refuses scaffoldSha and scaffolds together instead of picking one', () => {
    const parsed = parseRepo({ scaffoldSha: 'b'.repeat(40), scaffolds: [candidate()] })
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toContain('repos.0.scaffolds')
    expect(parsed.error.issues.map((issue) => issue.message).join(' ')).toContain(
      'cannot both be present'
    )
  })

  it('refuses duplicate scaffold ids', () => {
    const parsed = parseRepo({
      scaffolds: [candidate({ default: true }), candidate({ sha: 'd'.repeat(40), default: false })]
    })
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues.map((issue) => issue.message).join(' ')).toContain('more than once')
  })

  it('normalizes the legacy single scaffoldSha to one default candidate', () => {
    expect(peerComposeRepoScaffolds({ scaffoldSha: 'b'.repeat(40) })).toEqual([
      { scaffoldId: 'default', label: 'default', sha: 'b'.repeat(40), default: true }
    ])
    // `null` still means "nothing approved", never "use the base commit".
    expect(peerComposeRepoScaffolds({ scaffoldSha: null })).toEqual([])
  })
})

/**
 * A host with no deployment policy can be set up locally (the desktop's local Peer setup). The
 * local policy id is the one exception to "repos must approve at least one": the first draft picks
 * a repo, so Settings may save before one is chosen. Everything else still has to parse, and a
 * deployment policy keeps its whitelist.
 */
describe('local Peer policy', () => {
  const schedulerPath = '/abs/scheduler-policy.json'
  const schedulerDocument = JSON.stringify(
    {
      schemaVersion: 1,
      peerTrialScheduler: {
        command: '/usr/bin/env',
        args: ['python3', '-B', '/opt/swarm/current/code/peer_runner.py'],
        inputSchema: 2
      },
      controlPlane: { transport: 'orca-cli' }
    },
    null,
    2
  )

  function policy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schemaVersion: 1,
      policyId: 'orca-local-peer',
      archiveRoot: '/abs/archive',
      schedulerPolicies: [{ path: schedulerPath, sha256: sha256Text(schedulerDocument) }],
      repos: [],
      presets: [],
      approvedGrants: [],
      ...overrides
    }
  }

  it('accepts an empty repo list for the local policy id', () => {
    const parsed = PeerComposeHostPolicySchema.safeParse(policy())
    expect(parsed.success).toBe(true)
  })

  it('still refuses an empty repo list for a deployment policy id', () => {
    const parsed = PeerComposeHostPolicySchema.safeParse(policy({ policyId: 'host-a' }))
    expect(parsed.success).toBe(false)
    if (parsed.success) {
      return
    }
    expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toContain('repos')
    expect(parsed.error.issues.map((issue) => issue.message).join(' ')).toContain(
      'approve at least one repository'
    )
  })

  it('resolves a pinned scheduler policy that names the native transport', () => {
    const policyText = JSON.stringify(policy())
    const loaded = loadWith((path) =>
      path === POLICY_PATH ? policyText : path === schedulerPath ? schedulerDocument : ''
    )
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.scheduler.inputSchema).toBe(2)
    expect(loaded.scheduler.policy.controlPlane).toEqual({ transport: 'orca-cli' })
  })

  it('carries the integrator Forgejo bearer file path through to the scheduler policy', () => {
    // M3-ext (#612): the write token travels as a pinned file path, never an env value.
    const document = JSON.stringify({
      schemaVersion: 1,
      peerTrialScheduler: {
        command: '/usr/bin/env',
        args: ['python3', '-B', '/opt/swarm/current/code/peer_runner.py'],
        inputSchema: 2
      },
      controlPlane: { transport: 'orca-cli' },
      integrator: { forgejo: { bearerFile: '/run/peer/forgejo-bearer' } }
    })
    const schedulerRef = { path: schedulerPath, sha256: sha256Text(document) }
    const policyText = JSON.stringify(
      policy({ schedulerPolicies: [schedulerRef] })
    )
    const loaded = loadWith((path) =>
      path === POLICY_PATH ? policyText : path === schedulerPath ? document : ''
    )
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.scheduler.policy.integrator).toEqual({
      forgejo: { bearerFile: '/run/peer/forgejo-bearer' }
    })
  })

  it('refuses an integrator bearer file that is not an absolute path', () => {
    const document = JSON.stringify({
      schemaVersion: 1,
      peerTrialScheduler: {
        command: '/usr/bin/env',
        args: ['python3', '-B', '/opt/swarm/current/code/peer_runner.py']
      },
      controlPlane: { transport: 'orca-cli' },
      integrator: { forgejo: { bearerFile: 'relative/bearer' } }
    })
    const schedulerRef = { path: schedulerPath, sha256: sha256Text(document) }
    const policyText = JSON.stringify(policy({ schedulerPolicies: [schedulerRef] }))
    const loaded = loadWith((path) =>
      path === POLICY_PATH ? policyText : path === schedulerPath ? document : ''
    )
    expect(loaded.ok).toBe(false)
    if (loaded.ok) {
      return
    }
    expect(loaded.gaps.every((gap) => gap.code === 'policy_invalid')).toBe(true)
  })
})
