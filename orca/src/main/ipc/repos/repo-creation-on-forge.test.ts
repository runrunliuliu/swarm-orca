/**
 * `repos:createOnForge` only creates the server-side repo and forwards the
 * provider facade input. The renderer clones the returned cloneUrl through the
 * ordinary `repos:clone` path, so registration is not this handler's job.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createForgeRepositoryMock } = vi.hoisted(() => ({ createForgeRepositoryMock: vi.fn() }))

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('../../git/runner', () => ({ gitExecFileAsync: vi.fn() }))
vi.mock('../../repo-icon-autodetect', () => ({
  detectRepoIconAndUpstream: vi.fn(async () => ({}))
}))
vi.mock('../../worktree-root-preparation', () => ({
  prepareLocalWorktreeRootForRepo: vi.fn(async () => {})
}))
vi.mock('../registered-worktree-roots-cache', () => ({
  invalidateAuthorizedRootsCache: vi.fn(),
  invalidateAuthorizedRootsCacheForRepo: vi.fn()
}))
vi.mock('./repo-added-telemetry', () => ({ emitRepoAdded: vi.fn() }))
vi.mock('./repos-changed-notification', () => ({ notifyReposChanged: vi.fn() }))
vi.mock('./local-repo-registration', () => ({ addLocalRepoFromPath: vi.fn() }))
vi.mock('./remote-repo-registration', () => ({ addRemoteRepoFromPath: vi.fn() }))
vi.mock('./remote-repo-creation', () => ({ createRemoteRepo: vi.fn() }))
vi.mock('../../gitea/repo-create', () => ({
  createForgeRepository: createForgeRepositoryMock
}))

import { createRepoOnForge } from './repo-creation-handlers'

describe('repos:createOnForge', () => {
  beforeEach(() => {
    createForgeRepositoryMock.mockReset()
  })

  it('forwards the input to the gitea provider facade and returns its result', async () => {
    const created = {
      ok: true as const,
      repo: {
        owner: 'alice',
        name: 'demo',
        cloneUrl: 'http://127.0.0.1:3000/alice/demo.git',
        htmlUrl: 'http://127.0.0.1:3000/alice/demo'
      }
    }
    createForgeRepositoryMock.mockResolvedValue(created)

    await expect(
      createRepoOnForge({ name: 'demo', owner: 'alice', private: true, autoInit: true })
    ).resolves.toEqual(created)
    expect(createForgeRepositoryMock).toHaveBeenCalledWith({
      provider: 'gitea',
      name: 'demo',
      owner: 'alice',
      private: true,
      autoInit: true
    })
  })

  it('surfaces a provider failure unchanged', async () => {
    const failed = { ok: false as const, code: 'already_exists' as const, error: 'taken' }
    createForgeRepositoryMock.mockResolvedValue(failed)

    await expect(createRepoOnForge({ name: 'demo' })).resolves.toEqual(failed)
  })
})
