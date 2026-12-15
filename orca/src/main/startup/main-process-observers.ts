import { app } from 'electron'
import { join } from 'node:path'
import { AgentAwakeService } from '../agent-awake-service'
import { normalizeComputerAwakeMode } from '../../shared/computer-awake-mode'
import { registerSystemResumeBroadcast } from '../system-resume-broadcast'
import { agentHookServer } from '../agent-hooks/server'
import { buildPaneLivenessProbe } from '../agent-hooks/pane-liveness-probe-install'
import { isAgentStatusHooksEnabledForAgent } from '../agent-hooks/managed-agent-hook-controls'
import { installHookStatusSessionTabsRepublish } from '../agent-hooks/hook-status-session-tabs-republish'
import { initTelemetry, track } from '../telemetry/client'
import { setCodexTrustGrantTelemetry } from '../codex/codex-trust-grant-telemetry'
import { initObservability } from '../observability'
import { recordDurableCrashBreadcrumb } from '../crash-reporting/durable-crash-breadcrumb'
import { recoverPendingSkillTransactions } from '../skills/skill-transaction-startup-recovery'
import { initCohortClassifier } from '../telemetry/cohort-classifier'
import { initOnboardingCohortClassifier } from '../telemetry/onboarding-cohort-classifier'
import { StatsCollector } from '../stats/collector'
import { AgentSessionTransitionRecorder } from '../stats/agent-session-transition-recorder'
import { ClaudeUsageStore } from '../claude-usage/store'
import { CodexUsageStore } from '../codex-usage/store'
import { OpenCodeUsageStore } from '../opencode-usage/store'
import { MuseUsageStore } from '../muse-usage/store'
import { initPiUsagePath, installPiUsageStore } from '../pi-usage/store'
import { initAntigravityUsagePath, installAntigravityUsageStore } from '../antigravity-usage/store'
import { initDevinUsagePath, installDevinUsageStore } from '../devin-usage/store'
import { initCodebuddyUsagePath, installCodebuddyUsageStore } from '../codebuddy-usage/store'
import {
  AgentQuotaRoutingService,
  getInstalledAgentQuotaRoutingService,
  installAgentQuotaRoutingService
} from '../quota-routing/service'
import { collectPoolActivityEvidence } from '../quota-routing/pool-activity-evidence'
import { readCodexDefaultLaunchIdentity } from '../quota-routing/codex-routing-profiles'
import {
  collectActiveAgentTerminals,
  DevinAgentModelResolver
} from '../quota-routing/agent-model-resolver'
import { createPtyAgentTerminalResolver } from '../quota-routing/pty-agent-evidence'
import { installRepoMaintenanceIdleGate } from '../repo-maintenance-idle-gate'
import {
  createTaskRecordsUsageSource,
  withHookSessionFacts
} from '../task-records/task-records-worktree-usage'
import { createAiVaultSessionIndexLookup } from '../task-records/task-records-session-index-lookup'
import { createTranscriptCheckProbe } from '../task-records/task-records-transcript-check'
import { usageProviderForPaneKey } from '../task-records/task-records-pane-provider'
import { createTaskRecordsLiveRunSubscription } from './task-records-live-run-subscription'
import { mainProcessState as state } from './main-process-state'

export function initializeMainProcessObservers(): void {
  const store = state.store
  if (!store) {
    throw new Error('Store must be initialized before observers')
  }
  state.unsubscribeSystemResumeBroadcast = registerSystemResumeBroadcast()
  state.agentAwakeService = new AgentAwakeService()
  state.agentAwakeService.setMode(
    normalizeComputerAwakeMode(
      store.getSettings().computerAwakeMode,
      store.getSettings().keepComputerAwakeWhileAgentsRun
    )
  )
  // Why: start from empty — disk-hydrated status rows are UI continuity only; only this runtime's hook events keep the computer awake.
  state.agentAwakeService.setStatuses([])
  state.uninstallRepoMaintenanceIdleGate = installRepoMaintenanceIdleGate({
    isQuitting: () => state.isQuitting,
    getWorkingAgentCount: () => state.agentAwakeService?.getWorkingAgentCount() ?? 0
  })
  const unsubscribeStatusChanges = agentHookServer.subscribeStatusChanges((statuses) => {
    state.agentAwakeService?.setStatuses(statuses)
  })
  const unsubscribeStatusFreshness = agentHookServer.subscribeStatusFreshness((status) => {
    state.agentAwakeService?.observeStatusFreshness(status)
  })
  const uninstallHookStatusRepublish = installHookStatusSessionTabsRepublish(
    agentHookServer,
    () => state.runtime
  )
  state.unsubscribeAgentAwakeStatusChanges = () => {
    unsubscribeStatusChanges()
    unsubscribeStatusFreshness()
    uninstallHookStatusRepublish()
  }
  // Why: telemetry must init before any IPC handler/renderer can call track(); it's a no-op in dev and while TELEMETRY_ENABLED is false, so it's safe early.
  initTelemetry(store)
  const profileStateStartup = state.profileStateStartup
  if (profileStateStartup) {
    track('profile_state_authority_selected', {
      backend: profileStateStartup.backend,
      classification: profileStateStartup.classification,
      authority_mode: 'sqlite-established',
      runtime: profileStateStartup.runtime,
      migrated: profileStateStartup.migrated
    })
  }
  // Why: the breadcrumb alone never leaves the machine — it rides crash reports, and a hang is not
  // a crash (the app is force-quit, so no report is ever generated). Without this the incidence
  // number the watchdog exists to produce would sit unread on the user's disk. Must run after
  // initTelemetry: track() drops silently until the client and store are wired.
  if (state.hangDetection) {
    track('main_thread_hang_detected', {
      unresponsive_ms: Math.round(state.hangDetection.unresponsiveMs),
      self_recovered: state.hangDetection.selfRecovered
    })
  }
  // Why: the trust-grant module is bundled into plain-node CLI entries where
  // the telemetry client cannot load, so the tracker is injected here instead
  // of imported there.
  setCodexTrustGrantTelemetry(({ outcome, hostKind, lane, reason, errorClass, verifyClass }) => {
    track('codex_trust_grant', {
      outcome,
      host_kind: hostKind,
      lane,
      ...(reason !== undefined ? { fallback_reason: reason } : {}),
      ...(errorClass !== undefined ? { error_class: errorClass } : {}),
      ...(verifyClass !== undefined ? { verify_class: verifyClass } : {})
    })
  })
  // Why: the error-tracking lane (telemetry-error-tracking.md) is its own
  // composition root — independent of product telemetry — and must
  // initialize before any IPC handler / runtime span is created so the
  // tracer's active sink is populated at the moment the first span fires.
  // Honors DO_NOT_TRACK / ORCA_TELEMETRY_DISABLED / ORCA_DIAGNOSTICS_DISABLED
  // / CI internally; those gates do not need to be re-checked here.
  initObservability()
  recordDurableCrashBreadcrumb('main_process_lifecycle_started', {
    packaged: app.isPackaged,
    platform: process.platform
  })
  state.skillTransactionRecovery = recoverPendingSkillTransactions(
    join(app.getPath('userData'), 'skill-installs')
  )
  void state.skillTransactionRecovery
    .then((report) => {
      const result = report as {
        scanned: number
        recovered: number
        failures: { code: string }[]
        truncated: boolean
      }
      if (result.scanned || result.failures.length || result.truncated) {
        console.info('[skills] startup transaction recovery:', {
          scanned: result.scanned,
          recovered: result.recovered,
          failures: result.failures.map((failure) => failure.code),
          truncated: result.truncated
        })
      }
    })
    .catch((error) => console.warn('[skills] startup transaction recovery failed:', error))
  // Why: cohort-classifier reads repo count synchronously at every emit, so hydrate it here — before any IPC handler or window can trigger track().
  initCohortClassifier(store)
  initOnboardingCohortClassifier(store)
  state.stats = new StatsCollector()
  // Agent-session stats come from hook status transitions, the same truth the
  // sidebar and dashboard read — never from OSC terminal titles, which miss
  // hook-only agents and count any spinner TUI as an agent (#10201).
  const agentSessionRecorder = new AgentSessionTransitionRecorder(state.stats)
  agentHookServer.subscribeEnrichedStatus((enriched) => agentSessionRecorder.onStatus(enriched))
  agentHookServer.subscribePaneStatusClear((clear) => agentSessionRecorder.onCleared(clear))
  state.claudeUsage = new ClaudeUsageStore(store)
  state.codexUsage = new CodexUsageStore(store)
  state.openCodeUsage = new OpenCodeUsageStore(store)
  state.museUsage = new MuseUsageStore(store)
  // Why installed rather than assigned to `state`: the pi store needs the same treatment as
  // the four above, but `startup/main-process-state.ts` and the window composition root that
  // forwards those fields are not writable files in this slice.
  // `installPiUsageStore`/`getInstalledPiUsageStore` is the seam the IPC registrar and the
  // quit-time cache flush read; see the note on it in `pi-usage/store.ts`.
  initPiUsagePath(app.getPath('userData'))
  const piUsage = installPiUsageStore(store)
  // Antigravity (issue #211 P1) uses the same install seam for the same reason: the IPC
  // registrar and the catalog need the instance, and the state object that would carry a
  // `state.antigravityUsage` field is outside this slice.
  initAntigravityUsagePath(app.getPath('userData'))
  const antigravityUsage = installAntigravityUsageStore(store)
  // Devin and CodeBuddy usage scanners (issue #243) ride the same install seam.
  initDevinUsagePath(app.getPath('userData'))
  const devinUsage = installDevinUsageStore(store)
  initCodebuddyUsagePath(app.getPath('userData'))
  const codebuddyUsage = installCodebuddyUsageStore(store)
  const paneLivenessProbe = buildPaneLivenessProbe({
    getRuntime: () => state.runtime,
    getStore: () => state.store
  })
  const agentModelResolver = new DevinAgentModelResolver()
  installAgentQuotaRoutingService(
    new AgentQuotaRoutingService({
      userDataDir: app.getPath('userData'),
      agentModelResolver,
      getRateLimitState: () => state.rateLimits?.getState() ?? null,
      getProviderRuntime: (provider) => state.rateLimits?.getProviderRuntime(provider) ?? null,
      getPiUsageReader: () => piUsage,
      getDevinUsageReader: () => ({
        getScanState: () => {
          const scan = devinUsage.getScanState()
          return {
            enabled: scan.enabled,
            lastScanCompletedAt: scan.lastScanCompletedAt,
            lastScanError: scan.lastScanError,
            hasAnyData: scan.hasAnyDevinData
          }
        },
        getCachedDailyAggregates: () => devinUsage.getCachedDailyAggregates()
      }),
      getCodebuddyUsageReader: () => ({
        getScanState: () => {
          const scan = codebuddyUsage.getScanState()
          return {
            enabled: scan.enabled,
            lastScanCompletedAt: scan.lastScanCompletedAt,
            lastScanError: scan.lastScanError,
            hasAnyData: scan.hasAnyCodebuddyData
          }
        },
        getCachedDailyAggregates: () => codebuddyUsage.getCachedDailyAggregates()
      }),
      getActiveAgentTerminals: () =>
        collectActiveAgentTerminals(agentHookServer.getStatusSnapshot()),
      // AE-05: per-pool manual-activity evidence for auto-evolve admission.
      // Remote (SSH) rows have no local PTY facts, so their input is
      // unobservable and the affected pools hold rather than guess.
      getPoolActivityEvidence: () =>
        collectPoolActivityEvidence({
          getStatusRows: () => agentHookServer.getStatusSnapshot(),
          getCandidates: () => getInstalledAgentQuotaRoutingService()?.getCandidates() ?? [],
          modelResolver: agentModelResolver,
          isAutoEvolveRow: (row) =>
            getInstalledAgentQuotaRoutingService()?.autoEvolve.isAutoEvolveLaunchHandle(
              row.terminalHandle
            ) ?? false,
          getLastDrivingInputAt: (row) => {
            const runtime = state.runtime
            const handle = row.terminalHandle
            if (!runtime || !handle || row.connectionId) {
              return undefined
            }
            const ptyId = runtime.findPtyIdForTerminalHandle(handle)
            if (!ptyId) {
              return undefined
            }
            return runtime.terminalRunFacts.readLastDrivingInputAt(ptyId)
          },
          getPaneLiveness: paneLivenessProbe
        }),
      // AE-02: independent default evidence (re-read per call) and the host's
      // own status row for post-launch identity — never client claims.
      readDefaultLaunchIdentity: (agent, profile) =>
        agent === 'codex' &&
        state.runtime &&
        state.codexRuntimeHome?.isHostSystemDefaultRealHome() &&
        state.rateLimits?.getProviderRuntime('codex') === 'host' &&
        isAgentStatusHooksEnabledForAgent(store.getSettings(), 'codex')
          ? readCodexDefaultLaunchIdentity(join(app.getPath('home'), '.codex'), profile)
          : null,
      findAgentStatusRow: (terminalHandle) => {
        const rows = agentHookServer
          .getStatusSnapshot()
          .filter((entry) => entry.terminalHandle === terminalHandle)
        const row =
          rows.length === 1 && !rows[0].restoredUnconfirmed && !rows[0].connectionId
            ? rows[0]
            : null
        return row ? { agent: row.agentType ?? null, model: row.model ?? null } : null
      },
      getPtyAgentTerminal: createPtyAgentTerminalResolver(
        (paneKey) => agentHookServer.getStatusSnapshotForPane(paneKey),
        (ptyId) => state.runtime?.getPtyLiveAgent(ptyId) ?? null
      )
    })
  )
  // Task records settle a worktree's usage before its row is deleted (issue
  // #36). The source is bound here because the usage stores do not exist
  // when the Store is constructed; until this line a removal settles nothing.
  store.setTaskRecordsUsageSource(
    createTaskRecordsUsageSource({
      stores: {
        claude: state.claudeUsage,
        codex: state.codexUsage,
        opencode: state.openCodeUsage,
        muse: state.museUsage,
        pi: piUsage,
        antigravity: antigravityUsage,
        devin: devinUsage,
        codebuddy: codebuddyUsage
      },
      // Two calls of the same hook server at the same moment: the identities say
      // *which* session a pane reports, the status snapshot says what the row
      // observed about the run. Joining them keeps one source of truth (issue #53).
      sessionIdentities: () =>
        withHookSessionFacts(
          agentHookServer.getProviderSessionIdentities(),
          agentHookServer.getStatusSnapshot()
        ),
      providerForPaneKey: (paneKey) =>
        usageProviderForPaneKey(store.getWorkspaceSessionPartitions(), paneKey),
      // The archive snapshot's degraded source (issue #53 A). Bound here because
      // the scan reads the filesystem and the transcript check needs the gated fs
      // process: neither belongs on the synchronous metadata write path.
      archiveSnapshot: {
        sessionIndexLookup: createAiVaultSessionIndexLookup(),
        transcriptCheck: createTranscriptCheckProbe()
      }
    })
  )
  // Why a second subscription and not the stats recorder above: it must be bound
  // after the Store exists (it writes `taskRecords`), and it records the run while
  // the pane is still observable, so a TUI closed mid-task keeps its row (issue
  // #53 follow-up). The projection and its replay filter live in the shared
  // assembly so the headless entry observes the same facts (issue #68).
  // The disposer is intentionally dropped, as it always was here: this process's
  // observers live until it exits.
  createTaskRecordsLiveRunSubscription({
    subscribe: (listener) => agentHookServer.subscribeEnrichedStatus(listener),
    providerForPaneKey: (paneKey) =>
      usageProviderForPaneKey(store.getWorkspaceSessionPartitions(), paneKey),
    record: (observation) => store.recordTaskRecordLiveRun(observation)
  })
}
