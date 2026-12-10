#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { findMissingPackagedNativeVariants } = require('../packaged-runtime-node-modules.cjs')

export const SINGLE_ARCH_ENV = 'ORCA_MAC_SINGLE_ARCH'

// Why the environment variable only: pnpm appends extra script arguments to the last
// command in the build:mac chain, so a --single-arch flag would reach build-mac-local but
// never this preflight, and the two steps would disagree about the target architecture.
export function isSingleArchRequested(env = {}) {
  return env[SINGLE_ARCH_ENV] === '1'
}

/** electron-builder's arch name for the running host. */
export function electronArchForHost(arch = process.arch) {
  return arch === 'arm64' ? 'arm64' : 'x64'
}

/** Why: the active toolchain is CLT, not a full Xcode install. */
export function isCommandLineToolsOnly(xcodeSelectPath) {
  return /(?:^|\/)CommandLineTools(?:\/|$)/.test(xcodeSelectPath ?? '')
}

/**
 * Why a universal build needs more than a host install:
 * - Command Line Tools ship a Swift runtime with only the host architecture, so the
 *   other architecture's helper binaries cannot link.
 * - A normal pnpm install fetches only the host CPU's optional native variants.
 */
export function universalBuildBlockers({ xcodeSelectPath, missingVariants }) {
  const blockers = []
  if (!xcodeSelectPath) {
    blockers.push(
      'No Swift toolchain found: `xcode-select -p` is empty. Install Xcode or the Command Line Tools.'
    )
  } else if (isCommandLineToolsOnly(xcodeSelectPath)) {
    blockers.push(
      `Only Command Line Tools are selected (${xcodeSelectPath}). Their Swift runtime ships only ` +
        "the host architecture, so the other architecture's helper binaries cannot link."
    )
  }
  if (missingVariants.length > 0) {
    blockers.push(
      `Native dependency variants are not installed: ${missingVariants.join(', ')}.`
    )
  }
  return blockers
}

export function formatBlockedMessage({ hostArch, blockers, singleArchScript }) {
  return [
    `[build:mac] cannot build a universal (x64 + arm64) package on this ${hostArch} host:`,
    ...blockers.map((blocker) => `  - ${blocker}`),
    '',
    'Choose one:',
    `  1. Build a host-only (${hostArch}) package with the host toolchain:`,
    `       ${singleArchScript}`,
    '  2. Build a universal package:',
    '       install full Xcode and select it (sudo xcode-select -s /Applications/Xcode.app),',
    '       run `pnpm install:release` to add the x64 native dependency variants,',
    '       then re-run `pnpm run build:mac`.'
  ].join('\n')
}

function readXcodeSelectPath() {
  // Why DEVELOPER_DIR first: swift honours it, but xcode-select -p still prints the
  // CLT path, so trusting xcode-select alone would falsely block a machine whose Xcode
  // is exposed through that variable.
  const developerDir = process.env.DEVELOPER_DIR?.trim()
  if (developerDir) {
    return developerDir
  }
  try {
    return execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function collectMissingVariants(architectures) {
  const names = new Set()
  for (const arch of architectures) {
    const { missing } = findMissingPackagedNativeVariants('darwin', arch)
    for (const name of missing) {
      names.add(name)
    }
  }
  return [...names].sort()
}

function main() {
  if (process.platform !== 'darwin') {
    return
  }
  const singleArch = isSingleArchRequested(process.env)
  const hostArch = electronArchForHost()

  if (singleArch) {
    const missing = collectMissingVariants([hostArch])
    if (missing.length > 0) {
      console.error(
        `[build:mac] a host-only (${hostArch}) package needs native dependency variants that are not ` +
          `installed: ${missing.join(', ')}. Run 'pnpm install' (or 'pnpm install:release').`
      )
      process.exit(1)
    }
    return
  }

  const blockers = universalBuildBlockers({
    xcodeSelectPath: readXcodeSelectPath(),
    missingVariants: collectMissingVariants(['x64', 'arm64'])
  })
  if (blockers.length === 0) {
    return
  }
  console.error(
    formatBlockedMessage({
      hostArch,
      blockers,
      singleArchScript: 'pnpm run build:mac:single'
    })
  )
  process.exit(1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main()
}
