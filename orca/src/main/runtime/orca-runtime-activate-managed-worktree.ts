// @ts-nocheck -- mechanically split from OrcaRuntimeService; behavior is covered by AST equivalence and characterization tests.
import { randomUUID } from 'node:crypto'
import { OrcaRuntimeWithListManagedWorktrees } from './orca-runtime-list-managed-worktrees'
import type { RuntimeNavigationTarget } from '../../shared/runtime-navigation'
import { navigationTargetsClients, navigationTargetsHost } from '../../shared/runtime-navigation'
import { getRepoExecutionHostId } from '../../shared/execution-host'
import type { Repo } from '../../shared/repo-types'
import type { TuiAgent } from '../../shared/tui-agent'
import type { WorktreeStartupLaunch } from '../../shared/worktree/launch-types'
import type {
  WorktreeStartupDraftPaste,
  WorktreeStartupFollowup
} from './runtime-worktree-agent-startup'
import {
  buildWorktreeStartupForAgent,
  buildWorktreeStartupForDraft
} from './runtime-worktree-agent-startup'
import type { AgentLaunchPreferences } from '../../shared/agent-session-host-authority'
import type { Worktree } from '../../shared/worktree/types'
import type { WorktreeLineageResolution } from './runtime-worktree-lineage-resolution'
import type {
  WorkspaceLineage,
  WorktreeLineage,
  WorktreeLineageWarning
} from '../../shared/worktree/lineage-types'
import { recordCreatedWorktreeLineage as recordCreatedWorktreeLineageState } from './runtime-worktree-lineage-recording'
import {
  pasteWorktreeStartupDraftWhenReady,
  waitForWorktreeStartupDraft
} from './runtime-worktree-startup-readiness'
import { isExpectedAgentProcess } from '../../shared/agent-process-recognition'
import { StartupFollowupDeliveryRecords } from './startup-followup-delivery'
import { StartupFollowupDeliveryJournal } from './startup-followup-delivery-store'
import { runStartupFollowupDelivery } from './startup-followup-delivery-runner'
import type { StartupFollowupDeliveryRecord } from './startup-followup-delivery'
import type { CreateWorktreeResult } from '../../shared/worktree/create-types'
import { provisionWorktreeTerminals } from './runtime-worktree-terminal-provisioning'
import { waitForTraeStartupComposer } from './runtime-trae-startup-composer'

export class OrcaRuntimeWithActivateManagedWorktree extends OrcaRuntimeWithListManagedWorktrees {
  private readonly startupFollowupJournal = new StartupFollowupDeliveryJournal(this.runtimeId)
  private readonly startupFollowupDeliveries = new StartupFollowupDeliveryRecords({
    onFinish: (record) => this.startupFollowupJournal.persist(record)
  })

  /** Latest startup follow-up delivery record for a handle, or null. Read-only.
   *  Falls back to the durable store so a record survives a runtime restart
   *  (issue #498); persisted entries carry the producing runtimeId/appVersion. */
  getStartupFollowupDelivery(handle: string): StartupFollowupDeliveryRecord | null {
    const memory = this.startupFollowupDeliveries.latestForHandle(handle)
    return memory
      ? this.startupFollowupJournal.stamp(memory)
      : this.startupFollowupJournal.latestForHandle(handle)
  }

  async activateManagedWorktree(
    worktreeSelector: string,
    opts: {
      notifyClients?: boolean
      clientKind?: 'mobile' | 'runtime'
      navigation?: RuntimeNavigationTarget
    } = {}
  ): Promise<{
    repoId: string
    worktreeId: string
    activated: boolean
    /** Mobile-scoped slept-agent wake outcome. `unsupported-headless` means no
     *  renderer holds the sleeping records (headless `orca serve`), so nothing
     *  woke — clients must not present the worktree's agents as resumed. */
    sleepingAgentWake: 'requested' | 'unsupported-headless' | 'not-applicable'
  }> {
    this.assertGraphReady()
    const worktree = await this.resolveWorktreeSelector(worktreeSelector)
    const repo = this.store?.getRepo(worktree.repoId)
    if (!repo) {
      throw new Error('repo_not_found')
    }
    const navigation = opts.navigation ?? (opts.notifyClients === false ? 'caller' : 'all')
    const targetsHost = navigationTargetsHost(navigation)
    const targetsClients = navigationTargetsClients(navigation)

    if (!targetsHost && this.store?.getWorktreeMeta(worktree.id)?.isUnread) {
      // Why: mobile/web session activation intentionally bypasses renderer
      // selection, so the runtime must acknowledge the unread state itself.
      this.store.setWorktreeMeta(worktree.id, { isUnread: false })
      this.notifyWorktreesChanged(repo.id)
    }

    let sleepingAgentWake: 'requested' | 'unsupported-headless' | 'not-applicable' =
      'not-applicable'
    if (targetsHost || targetsClients) {
      // Why: inactive worktree terminal panes are renderer-owned and may not have
      // live PTYs until the desktop activates the worktree and mounts them.
      if (targetsHost) {
        this.notifyHostActivateWorktree(repo.id, worktree.id)
      }
      if (targetsClients) {
        this.notifyClientsActivateWorktree(repo.id, worktree.id)
      }
    }
    if (!targetsHost) {
      // Why: mobile/web selection needs fresh session surfaces without forcing
      // every attached desktop renderer to navigate to the phone's workspace.
      this.hydrateHeadlessMobileSessionTabsFromWorkspaceSession(worktree.id, {
        allowAttachedWindow: true
      })
      await this.refreshMobileSessionPtyRecords()
      this.notifyMobileSessionTabsChanged(worktree.id)
      // Why: a phone open must also wake the worktree's slept agents (experimental
      // agent sleep). Only the host renderer holds the sleeping records + wake
      // authority, so fire-and-forget ask it — mobile-scoped so web/desktop are
      // unaffected. Headless serve has no renderer to wake anything, so report
      // that explicitly instead of letting mobile assume the agents resumed.
      if (opts.clientKind === 'mobile') {
        if (this.getAvailableAuthoritativeWindow()) {
          this.notifier?.resumeSleepingAgents?.(worktree.id)
          sleepingAgentWake = 'requested'
        } else if (
          // Why: sleeping records are partitioned by execution host; reading
          // only the local partition would miss slept agents on SSH-host
          // worktrees and skip the headless warning for them.
          Object.values(
            this.store?.getWorkspaceSession?.(getRepoExecutionHostId(repo))
              .sleepingAgentSessionsByPaneKey ?? {}
          ).some((record) => record.worktreeId === worktree.id)
        ) {
          // Why: headless is only degraded when this worktree actually has a
          // persisted resume record. Ordinary mobile activation must not show
          // an unsupported warning merely because no desktop window is open.
          sleepingAgentWake = 'unsupported-headless'
        }
      }
    }
    return { repoId: repo.id, worktreeId: worktree.id, activated: true, sleepingAgentWake }
  }

  protected async buildStartupForDraft(
    repo: Repo,
    draft: string,
    requestedAgent?: TuiAgent,
    launchSource?: string
  ): Promise<{
    agent: TuiAgent
    startup: WorktreeStartupLaunch
    draftPaste?: WorktreeStartupDraftPaste
  } | null> {
    if (!this.store) {
      return null
    }
    return buildWorktreeStartupForDraft({
      repo,
      draft,
      ...(requestedAgent ? { requestedAgent } : {}),
      ...(launchSource ? { launchSource } : {}),
      settings: this.store.getSettings(),
      getLaunchPlatform: () => this.getAgentLaunchPlatformForRepo(repo)
    })
  }

  protected buildStartupForAgent(
    repo: Repo,
    agent: TuiAgent,
    prompt: string | undefined,
    launchPreferences?: AgentLaunchPreferences,
    launchInputs?: {
      agentArgs?: string | null
      launchSource?: string
    }
  ): { agent: TuiAgent; startup: WorktreeStartupLaunch; followup?: WorktreeStartupFollowup } {
    if (!this.store) {
      throw new Error('runtime_unavailable')
    }
    return buildWorktreeStartupForAgent({
      repo,
      agent,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(launchPreferences ? { launchPreferences } : {}),
      ...(launchInputs?.agentArgs !== undefined ? { agentArgs: launchInputs.agentArgs } : {}),
      ...(launchInputs?.launchSource ? { launchSource: launchInputs.launchSource } : {}),
      settings: this.store.getSettings(),
      getLaunchPlatform: () => this.getAgentLaunchPlatformForRepo(repo),
      toSessionOptions: (preferences) => this.toAgentSessionOptions(preferences)
    })
  }

  protected recordCreatedWorktreeLineage(
    worktree: Pick<Worktree, 'id' | 'instanceId'>,
    lineageResolution: WorktreeLineageResolution
  ): {
    lineage: WorktreeLineage | null
    workspaceLineage: WorkspaceLineage | null
    warnings: WorktreeLineageWarning[]
  } {
    return recordCreatedWorktreeLineageState(this.store, worktree, lineageResolution)
  }

  protected pasteStartupDraftWhenReady(handle: string, draft: WorktreeStartupDraftPaste): void {
    pasteWorktreeStartupDraftWhenReady(this.getWorktreeStartupReadinessHost(), handle, draft)
  }

  /** Only for a newly launched worker, before its first dispatch input. */
  async waitForFreshWorkerComposer(
    handle: string,
    agent: TuiAgent,
    timeoutMs: number,
    options: { signal?: AbortSignal; assertFresh?: () => void } = {}
  ): Promise<void> {
    const initialPtyId =
      this.getLivePtyForHandle(handle)?.pty.ptyId ?? this.getLiveLeafForHandle(handle).leaf.ptyId
    let ptyId = initialPtyId
    if (agent === 'trae') {
      const initialIncarnationId = this.ptysById.get(initialPtyId)?.incarnationId
      await waitForTraeStartupComposer(
        async () => {
          this.assertLiveTerminalHandleTargetsPty(handle, initialPtyId)
          const read = await this.readTerminal(handle, { screen: true })
          // A stale read must not become either readiness or a blocker for its replacement.
          this.assertLiveTerminalHandleTargetsPty(handle, initialPtyId)
          const currentPty = this.ptysById.get(initialPtyId)
          if (!currentPty?.connected || currentPty.incarnationId !== initialIncarnationId) {
            throw new Error('terminal_handle_stale')
          }
          return read
        },
        timeoutMs,
        options
      )
    } else {
      ptyId = await waitForWorktreeStartupDraft(
        { ...this.getWorktreeStartupReadinessHost(), getPtyId: () => initialPtyId },
        handle,
        agent,
        { timeoutMs, requireComposerMarker: true }
      )
    }
    if (!ptyId) {
      throw new Error('timeout')
    }
    this.assertLiveTerminalHandleTargetsPty(handle, ptyId)
    if (!this.ptysById.get(ptyId)?.connected) {
      throw new Error('terminal_handle_stale')
    }
  }

  /** Caller must own a fresh launch with no submitted task; this is not an idle lease. */
  async waitForTerminalStartup(
    handle: string,
    options: { timeoutMs: number; expectedIncarnationId?: string; signal?: AbortSignal }
  ): Promise<{ handle: string; agent: 'trae'; ready: true; incarnationId: string }> {
    const initialPtyId =
      this.getLivePtyForHandle(handle)?.pty.ptyId ?? this.getLiveLeafForHandle(handle).leaf.ptyId
    const pty = this.ptysById.get(initialPtyId)
    if (!pty?.connected || !pty.incarnationId) {
      throw new Error('terminal_handle_stale')
    }
    if (pty.launchAgent !== 'trae') {
      throw new Error('terminal_startup_agent_unsupported')
    }
    const { ptyId, incarnationId } = pty
    const generation = this.getPtyLifecycleGeneration(ptyId)
    const input = this.terminalRunFacts.readInputFence(ptyId, incarnationId)
    if (!input?.complete) {
      throw new Error('terminal_not_fresh')
    }
    const inputSequence = input.sequence
    const assertFresh = (): void => {
      this.assertLiveTerminalHandleTargetsPty(handle, ptyId)
      const current = this.ptysById.get(ptyId)
      if (
        !current?.connected ||
        current.incarnationId !== incarnationId ||
        current.launchAgent !== 'trae' ||
        this.getPtyLifecycleGeneration(ptyId) !== generation ||
        (options.expectedIncarnationId && options.expectedIncarnationId !== incarnationId)
      ) {
        throw new Error('terminal_handle_stale')
      }
      const lifecycle = this.agentPromptLifecycleByPtyId.get(ptyId)
      const explicit = this.getFreshExplicitAgentStatusForPty(handle, ptyId)
      if (
        (lifecycle?.workingSequence ?? 0) > 0 ||
        this.terminalRunFacts.readInputFence(ptyId, incarnationId)?.sequence !== inputSequence ||
        (explicit && explicit.status !== 'idle') ||
        this.agentPromptSubmissionTailByPtyId.has(`${ptyId}\u0000${generation}`)
      ) {
        throw new Error('terminal_not_fresh')
      }
    }
    await this.waitForFreshWorkerComposer(handle, 'trae', options.timeoutMs, {
      signal: options.signal,
      assertFresh
    })
    assertFresh()
    if (options.signal?.aborted) {
      throw new Error('request_aborted')
    }
    return { handle, agent: 'trae', ready: true, incarnationId }
  }

  protected sendStartupFollowupWhenReady(handle: string, followup: WorktreeStartupFollowup): void {
    // The delivery id doubles as the agent-prompt requestId, so the write
    // receipt, the delivery record and the trace span all correlate on one value.
    void runStartupFollowupDelivery(
      this.startupFollowupDeliveryHost(),
      this.startupFollowupDeliveries,
      handle,
      followup,
      randomUUID()
    )
  }

  protected async isStartupFollowupProcessActive(
    handle: string,
    expectedProcess: string
  ): Promise<boolean> {
    let ptyId = this.getLivePtyForHandle(handle)?.pty.ptyId ?? null
    if (!ptyId) {
      try {
        ptyId = this.getLiveLeafForHandle(handle).leaf.ptyId ?? null
      } catch {
        return false
      }
    }
    if (!ptyId || typeof this.ptyController?.getForegroundProcess !== 'function') {
      return false
    }
    try {
      const foreground = await this.ptyController.getForegroundProcess(ptyId)
      return isExpectedAgentProcess(foreground, expectedProcess)
    } catch {
      return false
    }
  }

  private startupFollowupDeliveryHost() {
    return {
      waitForTerminal: (handle: string, options?: Parameters<OrcaRuntimeWithActivateManagedWorktree['waitForTerminal']>[1]) =>
        this.waitForTerminal(handle, options),
      sendTerminalAgentPrompt: (
        handle: string,
        prompt: string,
        options: Parameters<OrcaRuntimeWithActivateManagedWorktree['sendTerminalAgentPrompt']>[2]
      ) => this.sendTerminalAgentPrompt(handle, prompt, options),
      isExpectedProcessActive: (handle: string, expectedProcess: string) =>
        this.isStartupFollowupProcessActive(handle, expectedProcess),
      getTerminalPromptRequestBinding: (handle: string) =>
        this.getTerminalPromptRequestBinding(handle)
    }
  }

  protected async provisionManagedWorktreeTerminals(args: {
    worktreeSelector: string
    worktreeId: string
    worktreePath: string
    setup?: CreateWorktreeResult['setup']
    defaultTabs?: CreateWorktreeResult['defaultTabs']
    primaryTerminalHandle?: string | null
    hasStartupTerminal: boolean
    setupCommandPlatform: 'windows' | 'posix'
    observeSetupCompletion?: boolean
    // Why: when the agent startup is sequenced to wait for setup
    // (waitForAgentStartup), the startup PTY runs a wrapper that already embeds
    // the setup command. Pass that wrapped command through so the Setup tab runs
    // the same script the agent is waiting on instead of a bare runner.
    wrappedSetupCommand?: string
    // Why: a workspace provisioned in the background must not pull the sidebar
    // to itself; the user never asked to look at these tabs.
    surfaceOwner?: false
  }): Promise<{ setupSpawned: boolean; setupTerminalHandle: string | null }> {
    return provisionWorktreeTerminals(this.getWorktreeTerminalProvisioningHost(), args)
  }
}
