import { describe, expect, it } from 'vitest'
import {
  PEER_COMPOSE_HOST_POLICY_ENV,
  PeerComposeHostPolicySchema
} from '../../../../../../shared/peer-compose'
import { loadPeerComposeHostPolicy } from './peer-compose-policy'

/**
 * The three ways a host can have no usable Peer compose policy (issue #185).
 *
 * `peerComposeOptions` reports them as `policy: null` plus a gap, so the renderer can only be as
 * precise as these answers are. This pins that each repair keeps its own location: the environment
 * variable a deployment must set, the path whose bytes are not JSON, and the first field of the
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
  it('names the environment variable a host without any policy has to set', () => {
    const loaded = loadWith(() => '', '')
    expect(loaded.ok).toBe(false)
    if (loaded.ok) {
      throw new Error('an unconfigured host cannot have a policy')
    }
    expect(loaded.sourcePath).toBeNull()
    expect(loaded.gaps).toHaveLength(1)
    expect(loaded.gaps[0]).toMatchObject({
      code: 'policy_unconfigured',
      field: PEER_COMPOSE_HOST_POLICY_ENV
    })
    // The env name is the whole repair for this state: there is no path to name yet.
    expect(loaded.gaps[0]?.message).toContain(PEER_COMPOSE_HOST_POLICY_ENV)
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

  it('keeps the three repairs distinguishable instead of one "policy invalid" line', () => {
    const unconfigured = loadWith(() => '', '')
    const notJson = loadWith(() => 'not json at all')
    const wrongShape = loadWith(() => JSON.stringify({ schemaVersion: 1 }))
    const messages = [unconfigured, notJson, wrongShape].map((loaded) => {
      if (loaded.ok) {
        throw new Error('expected a gap, not a policy')
      }
      return loaded.gaps[0]?.message ?? ''
    })
    expect(new Set(messages).size).toBe(3)
    expect(messages[1]).toContain(POLICY_PATH)
    expect(messages[2]).not.toContain(POLICY_PATH)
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
