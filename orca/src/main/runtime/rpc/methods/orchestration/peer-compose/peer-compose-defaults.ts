import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { gitExecFileAsync } from '../../../../../git/command-runner/git-exec-file'
import {
  readStartGrant,
  readStartGrantBinding,
  readStartGrantRevocation
} from '../../../../orchestration/start-grant-policy'
import type { OrchestrationDb } from '../../../../orchestration/db'
import type { PeerComposeGrantState, PeerComposeResolveDeps } from './peer-compose-resolve'

/**
 * The production half of the compose resolver: filesystem facts, one `git rev-parse` and the grant
 * rows this host actually holds. Everything is injected into `preparePeerCompose`, so the offline
 * tests exercise the same decisions without a repository, a network or a scheduler.
 */
export function defaultPeerComposeFsFacts(): PeerComposeResolveDeps['fs'] {
  return {
    realpath: (path) => realpathSync(path),
    exists: (path) => existsSync(path),
    isDirectory: (path) => {
      try {
        return statSync(path).isDirectory()
      } catch {
        return false
      }
    },
    isWritable: (path) => {
      try {
        accessSync(path, constants.W_OK)
        return true
      } catch {
        return false
      }
    }
  }
}

/** Resolve a ref to the full commit SHA, or `null` — never an abbreviated SHA, never a guess. */
export async function resolveGitCommitSha(repoPath: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await gitExecFileAsync(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: repoPath,
      timeout: 15_000
    })
    const sha = stdout.trim()
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null
  } catch {
    return null
  }
}

export function readGrantState(db: OrchestrationDb, grantId: string): PeerComposeGrantState {
  const grant = readStartGrant(db, grantId)
  if (!grant) {
    return {
      exists: false,
      revoked: false,
      boundRunId: null,
      expiresAt: null,
      maxWorkers: null,
      repoScopes: {}
    }
  }
  const revocation = readStartGrantRevocation(db, grantId)
  const binding = readStartGrantBinding(db, { grantId })
  const repoScopes: Record<string, string[] | null> = {}
  for (const scope of grant.repos) {
    repoScopes[scope.repoId] = scope.worktreeIds
  }
  return {
    exists: true,
    revoked: revocation !== undefined,
    boundRunId: binding?.runId ?? null,
    expiresAt: grant.deadline,
    maxWorkers: grant.maxWorkers,
    repoScopes
  }
}

export function defaultPeerComposeDeps(args: {
  db: OrchestrationDb
  now: () => number
  readFile: (path: string) => string
}): PeerComposeResolveDeps {
  return {
    now: args.now,
    readFile: args.readFile,
    fs: defaultPeerComposeFsFacts(),
    resolveBaseSha: resolveGitCommitSha,
    grantState: (grantId) => readGrantState(args.db, grantId)
  }
}
