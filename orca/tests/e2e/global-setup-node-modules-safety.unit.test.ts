import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { e2ePnpmEnv, PNPM_VERIFY_DEPS_BEFORE_RUN_ENV } from './e2e-dependency-safety'

const roots: string[] = []

function fingerprintNodeModules(root: string): Record<string, string> {
  const entries: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = path.join(dir, entry.name)
      const relative = path.relative(root, full).split(path.sep).join('/')
      if (entry.isSymbolicLink()) {
        entries[relative] = `link:${readlinkSync(full)}`
      } else if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        entries[relative] = `file:${createHash('sha256').update(readFileSync(full)).digest('hex')}`
      }
    }
  }
  walk(root)
  return entries
}

function createSharedDependencyFixture(): { workspace: string; providerModules: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), 'orca-e2e-pnpm-safety-'))
  roots.push(base)
  const workspace = path.join(base, 'workspace')
  const provider = path.join(base, 'provider')
  const providerModules = path.join(provider, 'node_modules')
  const providerPackage = path.join(provider, 'pkg', 'probe-dep')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(path.join(providerModules, '.bin'), { recursive: true })
  mkdirSync(path.join(providerModules, 'node-pty', 'build', 'Release'), { recursive: true })
  mkdirSync(path.join(providerModules, 'probe-tool'), { recursive: true })
  mkdirSync(providerPackage, { recursive: true })

  writeFileSync(
    path.join(providerModules, '.pnpm-workspace-state-v1.json'),
    `${JSON.stringify({ projectRoot: provider, settings: { nodeLinker: 'isolated' } })}\n`
  )
  writeFileSync(path.join(providerModules, '.modules.yaml'), "hoistPattern:\n  - '*'\n")
  writeFileSync(
    path.join(providerModules, '.bin', 'probe-tool'),
    `#!/bin/sh\nexport NODE_PATH="${providerModules}/.pnpm/node_modules"\nexec node "${providerModules}/probe-tool/index.js" "$@"\n`,
    { mode: 0o755 }
  )
  writeFileSync(
    path.join(providerModules, '.bin', 'probe-tool.cmd'),
    '@echo off\r\nnode "%~dp0..\\probe-tool\\index.js" %*\r\n'
  )
  writeFileSync(
    path.join(providerModules, 'probe-tool', 'index.js'),
    'console.log("probe-tool-ok")\n'
  )
  writeFileSync(path.join(providerModules, 'node-pty', 'build', 'Release', 'pty.node'), 'pty\n')
  writeFileSync(
    path.join(providerModules, 'node-pty', 'build', 'Release', 'spawn-helper'),
    'spawn-helper\n'
  )
  writeFileSync(
    path.join(providerPackage, 'package.json'),
    `${JSON.stringify({ name: 'probe-dep', version: '1.0.0', main: 'index.js' })}\n`
  )
  writeFileSync(path.join(providerPackage, 'index.js'), 'module.exports = {}\n')

  writeFileSync(
    path.join(workspace, 'package.json'),
    `${JSON.stringify(
      {
        name: 'workspace-probe',
        version: '1.0.0',
        scripts: {
          'build:cli': 'node -e "console.log(\'build:cli\')" && pnpm run prepare:cli-output',
          'prepare:cli-output': 'node -e "console.log(\'prepare:cli-output\')"'
        },
        dependencies: { 'probe-dep': 'file:../provider/pkg/probe-dep' }
      },
      null,
      2
    )}\n`
  )
  writeFileSync(path.join(workspace, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  writeFileSync(path.join(workspace, 'pnpm-workspace.yaml'), 'verifyDepsBeforeRun: install\n')
  symlinkSync(providerModules, path.join(workspace, 'node_modules'), 'dir')
  return { workspace, providerModules }
}

function envWithoutPnpmVerify(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env[PNPM_VERIFY_DEPS_BEFORE_RUN_ENV]
  return env
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('E2E shared node_modules safety', () => {
  it('keeps a linked provider untouched for CLI build and SKIP_BUILD prepare paths', () => {
    const { workspace, providerModules } = createSharedDependencyFixture()
    const before = fingerprintNodeModules(providerModules)
    const env = e2ePnpmEnv(workspace)

    expect(
      execSync('pnpm config get verify-deps-before-run', {
        cwd: workspace,
        env: envWithoutPnpmVerify(),
        encoding: 'utf8'
      }).trim()
    ).toBe('install')
    expect(
      execSync('pnpm config get verify-deps-before-run', {
        cwd: workspace,
        env,
        encoding: 'utf8'
      }).trim()
    ).toBe('false')

    execSync('pnpm run build:cli', { cwd: workspace, env, encoding: 'utf8' })
    execSync('pnpm run prepare:cli-output', { cwd: workspace, env, encoding: 'utf8' })

    expect(fingerprintNodeModules(providerModules)).toEqual(before)
    expect(
      readFileSync(path.join(providerModules, '.pnpm-workspace-state-v1.json'), 'utf8')
    ).not.toContain(workspace)
    expect(readFileSync(path.join(providerModules, '.bin', 'probe-tool'), 'utf8')).not.toContain(
      workspace
    )

    rmSync(path.join(workspace, 'node_modules'))
    const providerCommand =
      process.platform === 'win32'
        ? path.join(providerModules, '.bin', 'probe-tool.cmd')
        : path.join(providerModules, '.bin', 'probe-tool')
    expect(execSync(`"${providerCommand}"`, { encoding: 'utf8' })).toContain('probe-tool-ok')
  })
})
