import type { Repo } from '../../shared/repo-types'
import { getStoredRepoSshConnectionId } from '../repo-execution-host'
import {
  inspectRepoScaffold,
  writeRepoScaffold,
  type RepoScaffoldDoctorReport,
  type RepoScaffoldWriteResult
} from '../repo-scaffold/repo-scaffold'

type RuntimeRepositoryScaffoldDependencies = {
  resolveRepo: (selector: string) => Promise<Repo>
}

export type RepoScaffoldUnsupported = {
  status: 'unsupported'
  reason: string
}

export type RepoScaffoldDoctorResult = RepoScaffoldDoctorReport | RepoScaffoldUnsupported

/**
 * Scaffold init/doctor for already-registered repos (issue #751). Local and
 * runtime-host repos resolve to a path this process can write; SSH-connected
 * repos report `unsupported` rather than guessing at remote semantics.
 */
export class RuntimeRepositoryScaffoldCommands {
  constructor(private readonly deps: RuntimeRepositoryScaffoldDependencies) {}

  async scaffoldRepo(
    repoSelector: string,
    options: { includeOrcaYaml?: boolean } = {}
  ): Promise<{ status: 'written' } & RepoScaffoldWriteResult | RepoScaffoldUnsupported> {
    const repo = await this.deps.resolveRepo(repoSelector)
    if (getStoredRepoSshConnectionId(repo)) {
      return { status: 'unsupported', reason: 'SSH-connected repos are not supported' }
    }
    const result = await writeRepoScaffold(repo.path, options)
    return { status: 'written', ...result }
  }

  async doctorRepoScaffold(repoSelector: string): Promise<RepoScaffoldDoctorResult> {
    const repo = await this.deps.resolveRepo(repoSelector)
    if (getStoredRepoSshConnectionId(repo)) {
      return { status: 'unsupported', reason: 'SSH-connected repos are not supported' }
    }
    return inspectRepoScaffold(repo.path)
  }
}
