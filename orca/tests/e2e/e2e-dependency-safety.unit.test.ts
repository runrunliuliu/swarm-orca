import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PNPM_VERIFY_DEPS_BEFORE_RUN_ENV,
  e2ePnpmEnv,
  externalNodeModulesTarget
} from './e2e-dependency-safety'

const roots: string[] = []

function fixture(): { base: string; workspace: string; providerModules: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-deps-'))
  roots.push(base)
  const workspace = path.join(base, 'workspace')
  const providerModules = path.join(base, 'provider', 'node_modules')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(providerModules, { recursive: true })
  return { base, workspace, providerModules }
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('E2E node_modules link safety', () => {
  it('classifies missing, local, and external node_modules', () => {
    const { workspace, providerModules } = fixture()
    expect(externalNodeModulesTarget(workspace)).toBeNull()

    mkdirSync(path.join(workspace, 'node_modules'))
    expect(externalNodeModulesTarget(workspace)).toBeNull()

    rmSync(path.join(workspace, 'node_modules'), { recursive: true, force: true })
    symlinkSync(providerModules, path.join(workspace, 'node_modules'), 'dir')
    expect(externalNodeModulesTarget(workspace)).toBe(realpathSync(providerModules))
  })

  it('treats a node_modules symlink inside the worktree as local', () => {
    const { workspace } = fixture()
    const localModules = path.join(workspace, '.deps', 'node_modules')
    mkdirSync(localModules, { recursive: true })
    symlinkSync(localModules, path.join(workspace, 'node_modules'), 'dir')
    expect(externalNodeModulesTarget(workspace)).toBeNull()
  })

  it('fails fast on a broken node_modules symlink', () => {
    const { base, workspace } = fixture()
    symlinkSync(path.join(base, 'missing-modules'), path.join(workspace, 'node_modules'), 'dir')
    expect(() => externalNodeModulesTarget(workspace)).toThrow(/broken or unreadable symlink/)
  })

  it('forces pnpm dependency verification off for external node_modules', () => {
    const { workspace, providerModules } = fixture()
    symlinkSync(providerModules, path.join(workspace, 'node_modules'), 'dir')
    vi.stubEnv(PNPM_VERIFY_DEPS_BEFORE_RUN_ENV, 'install')
    expect(e2ePnpmEnv(workspace)[PNPM_VERIFY_DEPS_BEFORE_RUN_ENV]).toBe('false')
  })
})
