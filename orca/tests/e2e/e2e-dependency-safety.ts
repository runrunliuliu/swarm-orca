import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

export const PNPM_VERIFY_DEPS_BEFORE_RUN_ENV = 'PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN'

function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  )
}

/** Returns the real node_modules target when it resolves outside the worktree. */
export function externalNodeModulesTarget(root: string): string | null {
  const nodeModulesPath = path.join(root, 'node_modules')
  let stats
  try {
    stats = lstatSync(nodeModulesPath)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return null
    }
    throw new Error(
      `Unable to inspect ${nodeModulesPath}: ${error instanceof Error ? error.message : String(error)}. ` +
        'Fix or remove the node_modules link before running E2E.'
    )
  }
  if (!stats.isSymbolicLink()) {
    return null
  }

  let target: string
  try {
    target = realpathSync(nodeModulesPath)
  } catch (error) {
    throw new Error(
      `node_modules is a broken or unreadable symlink at ${nodeModulesPath}: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        'Point it at a prepared dependency directory or run pnpm install --frozen-lockfile in this worktree.'
    )
  }

  let rootReal: string
  try {
    rootReal = realpathSync(root)
  } catch {
    rootReal = path.resolve(root)
  }
  return isInside(rootReal, target) ? null : target
}

/** Env for E2E build commands; disables pnpm dep mutation only for shared node_modules. */
export function e2ePnpmEnv(root: string): NodeJS.ProcessEnv {
  const target = externalNodeModulesTarget(root)
  if (target === null) {
    return process.env
  }
  console.error(
    `[e2e] node_modules resolves outside this worktree (${target}); ` +
      'reusing it with pnpm dependency verification disabled so the shared install is not rewritten.'
  )
  return { ...process.env, [PNPM_VERIFY_DEPS_BEFORE_RUN_ENV]: 'false' }
}
