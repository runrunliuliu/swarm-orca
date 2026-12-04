import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensurePeerComposeTrialDirectory } from './peer-compose-defaults'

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
