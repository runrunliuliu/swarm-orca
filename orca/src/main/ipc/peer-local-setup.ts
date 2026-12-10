import { dialog, ipcMain } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { PeerComposeHostPolicySchema } from '../../shared/peer-compose'
import { PeerTrialRuntimeSchema } from '../../shared/peer-trial-runtime-schema'
import { writeDurableSecureJsonFile } from '../../shared/secure-file'
import { isGitRepoKind } from '../../shared/repo-kind'
import { LOCAL_PEER_POLICY_ID, type PeerLocalSetupOptions } from '../../shared/peer-local-setup'
import type { Store } from '../persistence'
import { hasRemoteFilesystemOwner } from './remote-filesystem-owner'
import { readHostRepoFacts } from '../runtime/runtime-host-repo-facts'
import {
  resolveRealPath,
  isNested
} from '../runtime/rpc/methods/orchestration/peer-compose/peer-compose-resolve'
import {
  isGitCommitReachable,
  defaultPeerComposeFsFacts,
  resolveGitCommitSha
} from '../runtime/rpc/methods/orchestration/peer-compose/peer-compose-defaults'

const policyId = LOCAL_PEER_POLICY_ID
const presetId = 'local'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const inputSchema = z
  .object({
    revision: z.string().nullable(),
    archiveRoot: z.string().min(1).refine(isAbsolute),
    model: z.string(),
    peers: z.number().int().min(1).max(32),
    minutes: z.number().int().min(1).max(10080),
    submissions: z.number().int().min(1).max(100000),
    repoId: z.string(),
    scaffoldSha: z.string()
  })
  .strict()

/**
 * The control plane this desktop should read profiles and the Runner from.
 *
 * The repository's own resolution (swarm/control_plane_readiness.py) is `SWARM_POINTER`, else
 * `SWARM_ARTIFACT_ROOT/current`, else `/opt/swarm/current`; a standalone install documented in
 * swarm/deploy/README.md puts the pointer under the user's data root instead. An explicit
 * SWARM_POINTER is honored alone, like the read-only installer check, so a misconfigured pointer is
 * reported rather than silently replaced by a different control plane.
 */
function installedCode(home: string): string {
  const explicit = process.env.SWARM_POINTER?.trim()
  const artifactRoot = process.env.SWARM_ARTIFACT_ROOT?.trim()
  const candidates = explicit
    ? [explicit]
    : [
        join(artifactRoot || '/opt/swarm', 'current'),
        ...(artifactRoot ? [] : [join(home, '.local', 'share', 'swarm', 'current')])
      ]
  const pointer = candidates.find((entry) =>
    existsSync(join(entry, 'code', 'peer_runner.py'))
  )
  if (!pointer) {
    throw new Error(
      'Cannot find an installed Swarm control plane at ' +
        candidates.join(' or ') +
        '. Run swarm/deploy/install.sh --apply first.'
    )
  }
  return realpathSync(join(pointer, 'code'))
}

function snapshot(store: Store) {
  if (
    store.getSettings().activeRuntimeEnvironmentId?.trim() ||
    process.env.PEER_COMPOSE_HOST_POLICY?.trim()
  ) {
    throw new Error('This host uses deployment-managed Peer settings.')
  }
  const home = homedir()
  const file = join(home, '.config', 'swarm', 'peer-compose-host-v1.json')
  const content = existsSync(file) ? readFileSync(file, 'utf8') : null
  const policy = content === null ? null : PeerComposeHostPolicySchema.parse(JSON.parse(content))
  if (policy && policy.policyId !== policyId)
    throw new Error('This policy is managed by deployment.')
  const code = installedCode(home)
  const runner = join(code, 'peer_runner.py')
  if (!readFileSync(runner, 'utf8').includes('"--native-control-plane"')) {
    throw new Error('Update the installed Swarm control plane to enable local Peer setup.')
  }
  const catalog = z
    .object({
      profiles: z.record(
        z.string(),
        z.object({
          agent: z.string(),
          blocked_reason: z.string().nullable().optional(),
          effort: z.string().nullable().optional(),
          backend_variant: z.string().nullable().optional()
        })
      )
    })
    .parse(
      JSON.parse(
        readFileSync(
          process.env.SWARM_WORKER_PROFILES || join(code, 'worker-model-profiles.json'),
          'utf8'
        )
      )
    )
  const runtimes = new Map<string, z.infer<typeof PeerTrialRuntimeSchema>>()
  for (const [model, profile] of Object.entries(catalog.profiles)) {
    if (profile.blocked_reason) continue
    const runtime = PeerTrialRuntimeSchema.safeParse({
      cli: 'orca',
      model,
      agent: profile.agent,
      ...(profile.effort ? { effort: profile.effort } : {}),
      ...(profile.backend_variant ? { backendVariant: profile.backend_variant } : {})
    })
    if (runtime.success) runtimes.set(model, runtime.data)
  }
  if (!runtimes.size) throw new Error('No enabled Worker model in the installed control plane.')
  const preset = policy?.presets.find((entry) => entry.presetId === presetId)
  const repos = store
    .getRepos()
    .filter((repo) => isGitRepoKind(repo) && !hasRemoteFilesystemOwner(repo))
  const models = Array.from(runtimes.keys())
  const options: PeerLocalSetupOptions = {
    revision: content === null ? null : digest(content),
    archiveRoot:
      policy?.archiveRoot ??
      (process.env.PEER_TRIAL_ARCHIVE_DIR || join(home, '.local/share/swarm/peer-archives')),
    models,
    model: preset?.runtime.model ?? models[0],
    peers: preset?.peers.max ?? 2,
    minutes: preset?.durationMinutes.max ?? 60,
    submissions: preset?.budget.maxSubmissions ?? 4,
    repos: repos.map((repo) => ({ id: repo.id, name: repo.displayName }))
  }
  return { file, runner, policy, runtimes, repos, options }
}

// Publish all bytes before making a new file visible, including when installers race.
function publishNew(file: string, value: unknown) {
  const temporary = file + '.' + randomUUID()
  try {
    writeDurableSecureJsonFile(temporary, value)
    linkSync(temporary, file)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
}

export function registerPeerLocalSetup(store: Store): void {
  ipcMain.handle('settings:peer-local-options', () => snapshot(store).options)
  ipcMain.handle('settings:peer-local-head', async (_event, repoId: string) => {
    const host = snapshot(store)
    const approved = host.policy?.repos.find((repo) => repo.repoId === repoId)
    const sha = approved?.scaffoldSha ?? approved?.scaffolds?.find((s) => s.default)?.sha
    if (sha) return sha
    const repo = host.repos.find((entry) => entry.id === repoId)
    return repo ? resolveGitCommitSha(repo.path, 'HEAD') : null
  })
  ipcMain.handle('settings:peer-local-save', async (_event, body: unknown) => {
    const input = inputSchema.parse(body)
    const host = snapshot(store)
    if (input.revision !== host.options.revision)
      throw new Error('Peer settings changed. Reopen the form.')
    const runtime = host.runtimes.get(input.model)
    if (!runtime) throw new Error('Select an enabled Worker model.')
    const repo = host.repos.find((entry) => entry.id === input.repoId)
    if (
      input.repoId &&
      (!repo ||
        !/^[0-9a-f]{40}$/.test(input.scaffoldSha) ||
        !(await isGitCommitReachable(repo.path, input.scaffoldSha)))
    ) {
      throw new Error('Select a registered repository and a valid starting commit.')
    }
    const fs = defaultPeerComposeFsFacts()
    const archiveRoot = resolveRealPath(resolve(input.archiveRoot), fs)
    for (const entry of host.repos) {
      const facts = await readHostRepoFacts({ store, repoId: entry.id })
      if (!facts) continue
      for (const path of [facts.repoPath, facts.workspaceRoot]) {
        const root = resolveRealPath(path, fs)
        if (archiveRoot === root || isNested(root, archiveRoot) || isNested(archiveRoot, root)) {
          throw new Error(
            'Choose an archive directory outside registered repositories and workspaces.'
          )
        }
      }
    }
    const repositories = [...(host.policy?.repos ?? [])]
    if (
      repo &&
      !repositories.some(
        (entry) =>
          entry.repoId === repo.id &&
          (entry.scaffoldSha === input.scaffoldSha ||
            entry.scaffolds?.some((s) => s.sha === input.scaffoldSha))
      )
    ) {
      if (repositories.some((entry) => entry.repoId === repo.id))
        throw new Error('This repository already has an approved starting commit.')
      repositories.push({ repoId: repo.id, scaffoldSha: input.scaffoldSha })
    }
    const scheduler = {
      schemaVersion: 1,
      peerTrialScheduler: {
        command: '/usr/bin/env',
        args: ['python3', '-B', host.runner],
        inputSchema: 2
      },
      controlPlane: { transport: 'orca-cli' }
    }
    if (process.platform === 'win32')
      throw new Error('Use deployment-managed scheduler settings on Windows.')
    accessSync(scheduler.peerTrialScheduler.command, constants.X_OK)
    const schedulerBytes = JSON.stringify(scheduler, null, 2)
    const sha256 = digest(schedulerBytes)
    const schedulerPath = join(dirname(host.file), 'peer-scheduler-' + sha256 + '.json')
    const preset = {
      presetId,
      label: 'Local Peer',
      runtime,
      peers: { suggested: input.peers, max: input.peers },
      boardSuggested: true,
      durationMinutes: { suggested: input.minutes, max: input.minutes },
      limits: {
        controllerLimit: 2,
        launchSkewMs: 30000,
        startupTimeoutMs: 120000,
        stopGraceMs: 30000,
        evaluatorDrainMs: 60000
      },
      budget: { maxSubmissions: input.submissions, maxCostUnits: null },
      evaluator: null,
      selection: { direction: 'maximize', tieBreak: ['earliestAccepted', 'candidateSha256'] }
    }
    const policy = PeerComposeHostPolicySchema.parse({
      ...host.policy,
      schemaVersion: 1,
      policyId,
      archiveRoot,
      schedulerPolicies: [{ path: schedulerPath, sha256 }],
      repos: repositories,
      presets: [...(host.policy?.presets.filter((p) => p.presetId !== presetId) ?? []), preset],
      approvedGrants: host.policy?.approvedGrants ?? []
    })
    const result = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Cancel', 'Save'],
      defaultId: 0,
      cancelId: 0,
      message: 'Save local Peer Swarm settings?',
      detail: [
        archiveRoot,
        runtime.agent + ' / ' + runtime.model,
        input.peers + ' peers · ' + input.minutes + ' min · ' + input.submissions + ' submissions',
        ...(repo ? [repo.path, input.scaffoldSha] : [])
      ].join('\n')
    })
    if (result.response !== 1) return false
    if (snapshot(store).options.revision !== input.revision)
      throw new Error('Peer settings changed. Reopen the form.')
    mkdirSync(archiveRoot, { recursive: true, mode: 0o700 })
    accessSync(archiveRoot, constants.W_OK)
    mkdirSync(dirname(host.file), { recursive: true, mode: 0o700 })
    if (!existsSync(schedulerPath)) publishNew(schedulerPath, scheduler)
    if (digest(readFileSync(schedulerPath, 'utf8')) !== sha256)
      throw new Error('Scheduler configuration changed.')
    if (input.revision === null) publishNew(host.file, policy)
    else writeDurableSecureJsonFile(host.file, policy)
    return true
  })
}
