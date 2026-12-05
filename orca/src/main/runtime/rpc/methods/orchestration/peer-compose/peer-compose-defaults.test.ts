import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensurePeerComposeTrialDirectory, isGitCommitReachable } from './peer-compose-defaults'

/**
 * The confirm-time directory guard (issue #168).
 *
 * Two contracts are pinned here: a trial directory is created only under the approved workspace
 * root, and a symlink that escapes it is refused *without* leaving an empty directory at the
 * escape target. The separator itself is `node:path`'s, so the same check is what makes a Windows
 * execution host (backslash realpath) pass instead of being refused as "outside".
 */
describe('peer compose trial directory', () => {
  let base: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'peer-compose-dir-'))
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('creates the trial directory under an existing workspace root', () => {
    const root = join(base, 'root')
    mkdirSync(root)
    const workingDir = join(root, '.orca', 'peer', 'draft-1', 'trial-1')

    expect(ensurePeerComposeTrialDirectory({ workingDir, workspaceRoot: root })).toEqual({
      ok: true
    })
    expect(existsSync(workingDir)).toBe(true)
  })

  it('creates the root too when the host has not made it yet', () => {
    const root = join(base, 'not-yet')
    const workingDir = join(root, '.orca', 'peer', 'draft-1', 'trial-1')

    expect(ensurePeerComposeTrialDirectory({ workingDir, workspaceRoot: root })).toEqual({
      ok: true
    })
    expect(existsSync(workingDir)).toBe(true)
  })

  it('refuses a symlinked parent that escapes the root, and creates nothing there', () => {
    const root = join(base, 'root')
    const outside = join(base, 'outside')
    mkdirSync(root)
    mkdirSync(outside)
    symlinkSync(outside, join(root, 'link'))
    const workingDir = join(root, 'link', 'trial-1')

    expect(ensurePeerComposeTrialDirectory({ workingDir, workspaceRoot: root })).toEqual({
      ok: false,
      reason: 'outside_workspace_root'
    })
    // The pre-create check is what keeps the refusal free of side effects.
    expect(existsSync(join(outside, 'trial-1'))).toBe(false)
  })

  it('refuses a working directory that is the root itself plus a sibling prefix', () => {
    const root = join(base, 'root')
    mkdirSync(root)
    // `/base/root-evil` must not count as nested under `/base/root`.
    const workingDir = join(base, 'root-evil', 'trial-1')

    expect(ensurePeerComposeTrialDirectory({ workingDir, workspaceRoot: root })).toEqual({
      ok: false,
      reason: 'outside_workspace_root'
    })
    expect(existsSync(workingDir)).toBe(false)
  })
})

/**
 * Scaffold reachability (issue #190).
 *
 * The schema can only check the SHA's shape; whether the object is a commit this checkout can start
 * from is a fact about the repo. A dangling object left by a rebase is exactly what `cat-file -e`
 * alone would accept, so the probe must also require a ref (or HEAD) to contain it.
 */
describe('peer compose scaffold reachability', () => {
  let repo: string
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.email=peer@example.test', '-c', 'user.name=peer', ...args], {
      cwd: repo,
      encoding: 'utf8'
    }).trim()

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'peer-compose-git-'))
    git('init', '-q')
    writeFileSync(join(repo, 'file.txt'), 'base\n')
    git('add', 'file.txt')
    git('commit', '-q', '-m', 'base')
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('accepts the HEAD commit and a commit contained in a branch', async () => {
    writeFileSync(join(repo, 'file.txt'), 'second\n')
    git('add', 'file.txt')
    git('commit', '-q', '-m', 'second')
    const head = git('rev-parse', 'HEAD')
    expect(await isGitCommitReachable(repo, head)).toBe(true)
    const parent = git('rev-parse', `${head}^`)
    expect(await isGitCommitReachable(repo, parent)).toBe(true)
  })

  it('refuses a commit object no ref reaches, and an unknown SHA', async () => {
    const tree = git('rev-parse', 'HEAD^{tree}')
    const dangling = git('commit-tree', tree, '-m', 'dangling')
    expect(dangling).toMatch(/^[0-9a-f]{40}$/)
    expect(await isGitCommitReachable(repo, dangling)).toBe(false)
    expect(await isGitCommitReachable(repo, 'f'.repeat(40))).toBe(false)
  })

  it('refuses a malformed value without running git', async () => {
    expect(await isGitCommitReachable(repo, 'main')).toBe(false)
    expect(await isGitCommitReachable(repo, 'A'.repeat(40))).toBe(false)
  })
})
