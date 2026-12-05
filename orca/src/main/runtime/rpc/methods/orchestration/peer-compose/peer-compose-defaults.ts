import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { gitExecFileAsync } from '../../../../../git/command-runner/git-exec-file'
import {
  readStartGrant,
  readStartGrantBinding,
  readStartGrantRevocation
} from '../../../../orchestration/start-grant-policy'
import type { OrchestrationDb } from '../../../../orchestration/db'
import type { PeerComposeGrantState, PeerComposeResolveDeps } from './peer-compose-resolve'
import { isNested, resolveRealPath } from './peer-compose-resolve'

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
  /**
   * The host's own repo registry (issue #188), already wired to the worktree placement rules in
   * `runtime-host-repo-facts.ts`. Injected rather than read here so this module stays free of the
   * runtime's store and a test can answer for one repo without a host.
   */
  hostRepoFacts: PeerComposeResolveDeps['hostRepoFacts']
}): PeerComposeResolveDeps {
  return {
    now: args.now,
    readFile: args.readFile,
    fs: defaultPeerComposeFsFacts(),
    resolveBaseSha: resolveGitCommitSha,
    grantState: (grantId) => readGrantState(args.db, grantId),
    hostRepoFacts: args.hostRepoFacts
  }
}

/**
 * Prepare the trial directory at confirm time — never at review time.
 *
 * The frozen bridge requires `workingDir` to exist before it writes anything, and the design says a
 * review leaves no directory behind. So the create happens here, after the snapshot and the
 * operation record, and it is verified again against the approved workspace root: a symlink placed
 * between review and confirm would otherwise let the write land outside the root the host approved.
 */
export function ensurePeerComposeTrialDirectory(args: {
  workingDir: string
  workspaceRoot: string
}): { ok: true } | { ok: false; reason: 'outside_workspace_root' | 'not_writable' } {
  const fs = defaultPeerComposeFsFacts()
  // Check containment *before* creating anything: a symlink planted between review and confirm
  // must not cause even an empty directory outside the approved root. `resolveRealPath` resolves
  // the nearest existing ancestor, so this works while the leaf (and possibly the root) is absent.
  const root = resolveRealPath(args.workspaceRoot, fs)
  const projected = resolveRealPath(args.workingDir, fs)
  if (projected !== root && !isNested(root, projected)) {
    return { ok: false, reason: 'outside_workspace_root' }
  }
  try {
    mkdirSync(args.workingDir, { recursive: true, mode: 0o700 })
  } catch {
    return { ok: false, reason: 'not_writable' }
  }
  let resolved: string
  let realRoot: string
  try {
    resolved = fs.realpath(args.workingDir)
    realRoot = fs.realpath(args.workspaceRoot)
  } catch {
    return { ok: false, reason: 'not_writable' }
  }
  // Re-check the real path after creation: the pre-create check resolved a possibly-missing tail,
  // and a symlink could have appeared in it between the two calls. `isNested` follows the host
  // separator, so a Windows execution host is not refused as "outside" for using backslashes.
  if (resolved !== realRoot && !isNested(realRoot, resolved)) {
    return { ok: false, reason: 'outside_workspace_root' }
  }
  if (!fs.isWritable(resolved)) {
    return { ok: false, reason: 'not_writable' }
  }
  return { ok: true }
}
