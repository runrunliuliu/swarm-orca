import { describe, expect, it, vi } from 'vitest'
import { runProcess } from './child-process/run-process'
import { applyCheckoutEnv } from './checkout-env'

vi.mock('./child-process/run-process', () => ({ runProcess: vi.fn() }))

describe('PTY checkout identity', () => {
  it.each([
    ['.git\n./.git\n', '', 'primary'],
    ['../repo/.git/worktrees/task\n../repo/.git\n', '', 'worktree'],
    ['', 'fatal: not a git repository', 'non-git'],
    ['', 'fatal: detected dubious ownership', undefined]
  ] as const)('replaces stale launch facts for %s %s', async (stdout, stderr, expected) => {
    vi.mocked(runProcess).mockResolvedValue({
      stdout,
      stderr,
      code: stderr ? 128 : 0,
      timedOut: false,
      signal: null
    })
    const env = { ORCA_CHECKOUT_KIND: 'stale', ORCA_REPO_ID: 'stale' }
    await applyCheckoutEnv(env, process.cwd(), 'repo::/project', 'sh')
    expect(env.ORCA_CHECKOUT_KIND).toBe(expected)
    expect(env.ORCA_REPO_ID).toBe('repo')
  })
})
