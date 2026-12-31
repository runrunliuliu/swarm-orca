import type { PublicKnownRuntimeEnvironment } from '../shared/runtime-environments'
import type {
  RuntimeRepoList,
  RuntimeRepoSearchRefs,
  RuntimeWorktreeListResult,
  RuntimeWorktreePsResult,
  RuntimeWorktreeRecord
} from '../shared/runtime-types'
import type { MemorySnapshot, WorktreeMemory } from '../shared/process-stats-types'
import { formatListingHostScope, type WithAnnotatedHostScope } from './omitted-host-scope-selectors'

export function formatMemorySnapshot(snapshot: MemorySnapshot): string {
  const topWorktrees = [...snapshot.worktrees].sort((a, b) => b.memory - a.memory).slice(0, 10)
  const hostAvailable = snapshot.host.availableMemory ?? snapshot.host.freeMemory
  const hostAvailableSource = snapshot.host.availableMemorySource ?? 'free-memory'
  const lines = [
    `collectedAt: ${new Date(snapshot.collectedAt).toISOString()}`,
    `totalMemory: ${formatByteCount(snapshot.totalMemory)}`,
    `processMemoryMetric: ${formatProcessMemoryMetric(snapshot.processMemoryMetric)}`,
    ...formatCommitLines(snapshot),
    `totalCpu: ${formatCpu(snapshot.totalCpu)}`,
    [
      `hostUsed: ${formatByteCount(snapshot.host.usedMemory)}`,
      `/ ${formatByteCount(snapshot.host.totalMemory)}`,
      `(${snapshot.host.memoryUsagePercent.toFixed(1)}%)`
    ].join(' '),
    [`hostAvailable: ${formatByteCount(hostAvailable)}`, `(${hostAvailableSource})`].join(' '),
    [
      `app: ${formatByteCount(snapshot.app.memory)}`,
      `(main ${formatByteCount(snapshot.app.main.memory)},`,
      `renderer ${formatByteCount(snapshot.app.renderer.memory)},`,
      `other ${formatByteCount(snapshot.app.other.memory)})`
    ].join(' '),
    `worktrees: ${snapshot.worktrees.length}`
  ]

  if (topWorktrees.length === 0) {
    lines.push('topWorktrees: none')
    return lines.join('\n')
  }

  lines.push('', 'Top worktrees:')
  for (const worktree of topWorktrees) {
    lines.push(formatWorktreeMemoryLine(worktree))
  }
  if (snapshot.worktrees.length > topWorktrees.length) {
    lines.push(`... ${snapshot.worktrees.length - topWorktrees.length} more worktrees`)
  }
  return lines.join('\n')
}

function formatWorktreeMemoryLine(worktree: WorktreeMemory): string {
  return [
    `- ${worktree.worktreeName}`,
    `${formatByteCount(worktree.memory)}`,
    ...(worktree.privateMemory === undefined
      ? []
      : [`${formatByteCount(worktree.privateMemory)} committed`]),
    `${formatCpu(worktree.cpu)}`,
    `${worktree.sessions.length} session${worktree.sessions.length === 1 ? '' : 's'}`
  ].join('  ')
}

// Why omitted rather than zeroed: a host that predates the field, or cannot read
// commit at all, must not be printed as agents committing nothing.
function formatCommitLines(snapshot: MemorySnapshot): string[] {
  if (typeof snapshot.totalPrivateMemory !== 'number') {
    return []
  }
  return [
    `totalPrivateMemory: ${formatByteCount(snapshot.totalPrivateMemory)}`,
    `processCommitMetric: ${formatProcessCommitMetric(snapshot.processCommitMetric)}`
  ]
}

function formatProcessCommitMetric(metric: MemorySnapshot['processCommitMetric']): string {
  return metric === 'private-bytes'
    ? 'summed private bytes; committed memory, counted whether resident or paged out'
    : `summed ${metric ?? 'unknown'}`
}

function formatCpu(cpu: number): string {
  return `${cpu.toFixed(1)}%`
}

function formatProcessMemoryMetric(metric: MemorySnapshot['processMemoryMetric']): string {
  return metric === 'working-set'
    ? 'summed working set; shared pages may repeat'
    : 'summed RSS; shared or aliased pages may repeat'
}

function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const formatted = value >= 10 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)
  return `${formatted} ${units[unitIndex]}`
}

export function formatEnvironmentList(result: {
  environments: PublicKnownRuntimeEnvironment[]
}): string {
  if (result.environments.length === 0) {
    return 'No saved environments.'
  }
  return result.environments
    .map(
      (environment) =>
        `${environment.id}  ${environment.name}  ${environment.endpoints[0]?.endpoint ?? 'no-endpoint'}`
    )
    .join('\n')
}

export function formatEnvironment(environment: PublicKnownRuntimeEnvironment): string {
  return [
    `id: ${environment.id}`,
    `name: ${environment.name}`,
    `runtimeId: ${environment.runtimeId ?? 'unknown'}`,
    `lastUsedAt: ${environment.lastUsedAt ?? 'never'}`,
    `preferredEndpointId: ${environment.preferredEndpointId}`,
    ...environment.endpoints.map(
      (endpoint) => `endpoint: ${endpoint.id} ${endpoint.kind} ${endpoint.endpoint}`
    )
  ].join('\n')
}

export function formatWorktreePs(result: WithAnnotatedHostScope<RuntimeWorktreePsResult>): string {
  const scope = formatListingHostScope(result.hostScope)
  if (result.worktrees.length === 0) {
    return `No worktrees found.\n${scope}`
  }
  const body = result.worktrees
    .map(
      (worktree) =>
        `${worktree.repo} ${worktree.branch}  host=${worktree.hostId ?? 'unverifiable'}  live:${worktree.liveTerminalCount}  pty:${worktree.hasAttachedPty ? 'yes' : 'no'}  unread:${worktree.unread ? 'yes' : 'no'}\n${worktree.path}${worktree.preview ? `\npreview: ${worktree.preview}` : ''}`
    )
    .join('\n\n')
  const bodyWithScope = `${body}\n\n${scope}`
  return result.truncated
    ? `${bodyWithScope}\ntruncated: showing ${result.worktrees.length} of ${result.totalCount}`
    : bodyWithScope
}

export function formatRepoList(result: RuntimeRepoList): string {
  if (result.repos.length === 0) {
    return 'No repos found.'
  }
  return result.repos.map((repo) => `${repo.id}  ${repo.displayName}  ${repo.path}`).join('\n')
}

export function formatRepoShow(result: { repo: Record<string, unknown> }): string {
  return Object.entries(result.repo)
    .map(
      ([key, value]) =>
        `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`
    )
    .join('\n')
}

export function formatRepoRefs(result: RuntimeRepoSearchRefs): string {
  if (result.refs.length === 0) {
    return 'No refs found.'
  }
  return result.truncated ? `${result.refs.join('\n')}\n\ntruncated: yes` : result.refs.join('\n')
}

export type RepoScaffoldCliResult =
  | { status: 'written'; created: string[]; existing: string[] }
  | { status: 'unsupported'; reason: string }

export type RepoScaffoldDoctorCliResult =
  | {
      agentsMd: 'missing' | 'present'
      orcaYaml: 'missing' | 'present'
      status: 'missing' | 'ok' | 'incomplete'
      missingSections: string[]
    }
  | { status: 'unsupported'; reason: string }

export function formatRepoScaffold(result: RepoScaffoldCliResult): string {
  if (result.status === 'unsupported') {
    return `unsupported: ${result.reason}`
  }
  const lines: string[] = []
  if (result.created.length > 0) {
    lines.push(`created: ${result.created.join(', ')}`)
  }
  if (result.existing.length > 0) {
    lines.push(`already present (untouched): ${result.existing.join(', ')}`)
  }
  return lines.length > 0 ? lines.join('\n') : 'nothing to write'
}

export function formatRepoScaffoldDoctor(result: RepoScaffoldDoctorCliResult): string {
  if (result.status === 'unsupported') {
    return `unsupported: ${result.reason}`
  }
  const lines = [
    `status: ${result.status}`,
    `AGENTS.md: ${result.agentsMd}`,
    `orca.yaml: ${result.orcaYaml}`
  ]
  if (result.missingSections.length > 0) {
    lines.push(`missing sections: ${result.missingSections.join(', ')}`)
  }
  return lines.join('\n')
}

export function formatWorktreeList(
  result: WithAnnotatedHostScope<RuntimeWorktreeListResult>
): string {
  const scope = formatListingHostScope(result.hostScope)
  if (result.worktrees.length === 0) {
    return `No worktrees found.\n${scope}`
  }
  const body = result.worktrees
    .map((worktree) => {
      const childCount = worktree.childWorktreeIds?.length ?? 0
      // Why: an archived row still exists and is restorable; without the marker a
      // text listing looks identical to an active one and `unarchive` reads as a
      // no-op guess. Absent stays absent for compatibility with older hosts.
      const archived = worktree.isArchived ? '\narchived: true' : ''
      return `${String(worktree.id)}  ${String(worktree.branch)}  host=${String(worktree.hostId ?? 'unverifiable')}  ${String(worktree.path)}\ndisplayName: ${String(worktree.displayName ?? '')}\nparentWorktreeId: ${String(worktree.parentWorktreeId ?? 'null')}\nchildWorktreeIds: ${childCount > 0 ? worktree.childWorktreeIds.join(',') : '[]'}\nlinkedIssue: ${String(worktree.linkedIssue ?? 'null')}\ncomment: ${String(worktree.comment ?? '')}${archived}`
    })
    .join('\n\n')
  const bodyWithScope = `${body}\n\n${scope}`
  return result.truncated
    ? `${bodyWithScope}\ntruncated: showing ${result.worktrees.length} of ${result.totalCount}`
    : bodyWithScope
}

export function formatWorktreeShow(result: {
  worktree: RuntimeWorktreeRecord
  taskWorkspace?: { state: string; reasons: string[]; checkedAt: number }
}): string {
  const worktree = result.worktree
  const lines = Object.entries(worktree).map(
    ([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`
  )
  // Why last and only when present: older runtimes do not answer this, and the record itself is
  // still the primary content of the command.
  if (result.taskWorkspace) {
    const { state, reasons } = result.taskWorkspace
    lines.push(`taskWorkspace: ${state}${reasons.length > 0 ? ` (${reasons.join('; ')})` : ''}`)
  }
  return lines.join('\n')
}

/** M4: one block per unsettled task create — the recorded state and what is actually on disk. */
export function formatTaskCreateStatus(result: {
  repoId: string
  repoPath: string
  attempts: {
    attempt: {
      requestId: string
      branch: string
      worktreePath: string
      state: string
      reasons: string[]
      observation?: { state: string; at: number; reasons: string[] }
    }
    observation: { state: string; reasons: string[]; ghostRegistration: boolean; directoryExists: boolean }
  }[]
}): string {
  if (result.attempts.length === 0) {
    return `no unsettled task creates for ${result.repoPath}`
  }
  return [
    `${result.attempts.length} unsettled task create(s) for ${result.repoPath}`,
    ...result.attempts.map(({ attempt, observation }) =>
      [
        `- ${attempt.worktreePath} (branch ${attempt.branch})`,
        `  recorded: ${attempt.state}${attempt.reasons.length > 0 ? ` — ${attempt.reasons.join('; ')}` : ''}`,
        `  on disk: ${observation.state} (directory ${observation.directoryExists ? 'present' : 'missing'}${observation.ghostRegistration ? ', registration without directory' : ''})`,
        ...(attempt.observation
          ? [`  last seen: ${attempt.observation.state}`]
          : []),
        ...(observation.reasons.length > 0 ? [`  reasons: ${observation.reasons.join('; ')}`] : [])
      ].join('\n')
    )
  ].join('\n')
}
