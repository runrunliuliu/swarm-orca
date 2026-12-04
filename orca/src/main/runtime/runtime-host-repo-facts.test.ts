import { describe, expect, it } from 'vitest'
import type { Repo } from '../../shared/repo-types'
import { readHostRepoFacts, type HostRepoFactsStore } from './runtime-host-repo-facts'

/**
 * Issue #188: the compose policy may omit `repos[].repoPath` / `repos[].workspaceRoot`.
 *
 * This is the host half of that derivation. It must answer with the repo's own path and with the
 * root worktree creation would use for it — never a default, never the cwd — and it must answer
 * `null` (a named gap upstream) when the registry or the placement settings cannot supply them.
 */

function repo(overrides: Partial<Repo> = {}): Repo {
  return {
    id: 'repo-a',
    path: '/srv/repos/app',
    displayName: 'app',
    badgeColor: '#123456',
    addedAt: 1_700_000_000_000,
    ...overrides
  }
}

function store(overrides: Partial<HostRepoFactsStore> = {}): HostRepoFactsStore {
  return {
    getRepo: (repoId) => (repoId === 'repo-a' ? repo() : undefined),
    getRepos: () => [repo()],
    getSettings: () => ({ workspaceDir: '/srv/workspaces', nestWorkspaces: false }),
    ...overrides
  }
}

describe('host repo facts', () => {
  it('answers with the registered checkout and the root worktree creation would use', async () => {
    const facts = await readHostRepoFacts({ store: store(), repoId: 'repo-a' })
    expect(facts).toEqual({
      repoId: 'repo-a',
      repoPath: '/srv/repos/app',
      workspaceRoot: '/srv/workspaces',
      source: 'host_registry'
    })
  })

  it('finds a repo through the registry listing when there is no single-id lookup', async () => {
    const facts = await readHostRepoFacts({
      store: store({ getRepo: undefined }),
      repoId: 'repo-a'
    })
    expect(facts?.repoPath).toBe('/srv/repos/app')
  })

  it('honours a repo-scoped workspace root, the same override create would use', async () => {
    const facts = await readHostRepoFacts({
      store: store({ getRepo: () => repo({ worktreeBasePath: '/srv/custom-workspaces' }) }),
      repoId: 'repo-a'
    })
    expect(facts?.workspaceRoot).toBe('/srv/custom-workspaces')
  })

  it('answers null for a repo this host does not have, instead of inventing a path', async () => {
    expect(await readHostRepoFacts({ store: store(), repoId: 'repo-missing' })).toBeNull()
  })

  it('answers null when the host has no settings to place a worktree with', async () => {
    expect(
      await readHostRepoFacts({ store: store({ getSettings: undefined }), repoId: 'repo-a' })
    ).toBeNull()
    expect(await readHostRepoFacts({ store: null, repoId: 'repo-a' })).toBeNull()
  })

  it('answers null when the store cannot read its own settings', async () => {
    expect(
      await readHostRepoFacts({
        store: store({
          getSettings: () => {
            throw new Error('settings unreadable')
          }
        }),
        repoId: 'repo-a'
      })
    ).toBeNull()
  })
})
