import { computeWorkspaceRootAsync, getWorktreePathSettings } from '../ipc/worktree-logic'
import { getWorktreeMirrorDistro } from '../project-runtime-git-options'
import type { Repo } from '../../shared/repo-types'
import type { GlobalSettings } from '../../shared/global-settings-types'
import type { Store } from '../persistence'
import type { PeerComposeHostRepoFacts } from '../../shared/peer-compose'

/**
 * What this host already knows about a registered repo: where it is, and which directory its
 * worktrees are allocated under (issue #188).
 *
 * Why it exists: `peer-compose-host-v1` used to demand `repos[].repoPath` and `repos[].workspaceRoot`
 * per launch, although the first is the host's own repo registration and the second is by definition
 * `computeWorkspaceRoot(repoPath, workspaceDir)` on that host. Both are host facts; a policy that
 * restates them can only drift from them.
 *
 * The placement is deliberately resolved through the same two calls worktree creation uses
 * (`getWorktreePathSettings` + `computeWorkspaceRoot`), including the project-runtime mirror distro,
 * so "the root the policy used to record" and "the root a new worktree lands in" cannot disagree for
 * a reason other than the host's settings changing. `null` means this host has no such repo (or no
 * settings to place it with) — never a guessed path.
 */
export type HostRepoFacts = PeerComposeHostRepoFacts

/**
 * The narrow slice of the store this needs. Structural on purpose: the runtime's `RuntimeStore` and
 * a test double both satisfy it, and a store without settings cannot place anything, so it answers
 * `null` instead of inventing a root.
 */
export type HostRepoFactsStore = {
  getRepo?: (repoId: string) => Repo | undefined
  getRepos?: () => readonly Repo[]
  getSettings?: () => Pick<GlobalSettings, 'workspaceDir' | 'nestWorkspaces'> &
    Partial<Pick<GlobalSettings, 'localWindowsRuntimeDefault'>>
  getProjects?: Store['getProjects']
}

export async function readHostRepoFacts(args: {
  store: HostRepoFactsStore | null
  repoId: string
}): Promise<HostRepoFacts | null> {
  const { store, repoId } = args
  if (!store?.getSettings) {
    return null
  }
  const repo =
    store.getRepo?.(repoId) ?? store.getRepos?.().find((candidate) => candidate.id === repoId)
  if (!repo) {
    return null
  }
  let settings: ReturnType<NonNullable<HostRepoFactsStore['getSettings']>>
  try {
    settings = store.getSettings()
  } catch {
    // A store that cannot answer its own settings cannot place a worktree either.
    return null
  }
  const pathSettings = getWorktreePathSettings(repo, settings, getWorktreeMirrorDistro(store, repo))
  const workspaceRoot = await computeWorkspaceRootAsync(repo.path, pathSettings)
  return { repoId: repo.id, repoPath: repo.path, workspaceRoot, source: 'host_registry' }
}
