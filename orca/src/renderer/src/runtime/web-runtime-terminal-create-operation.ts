import { buildDefaultTerminalOptions } from '@/lib/pane-manager/pane-terminal-options'
import { createAgentSessionKeyboardOptions } from './agent-session-keyboard-capability'
import type { RuntimeRpcResponse } from '../../../shared/runtime-rpc-envelope'
import type { RuntimeMobileSessionCreateTerminalResult } from '../../../shared/runtime-types'
import type { RuntimeAgentLaunchPromptDelivery } from '../../../shared/agent-session-host-authority'
import { toRuntimeExecutionHostId } from '../../../shared/execution-host'
import { translate } from '../i18n/i18n'
import { useAppStore } from '../store'
import { agentResumeHostAuthorityCapability } from './agent-resume-host-authority-capability'
import {
  createAgentSessionCreateOperation,
  withAgentSessionCreateOperationId
} from './agent-session-create-operation'
import { runRemoteAgentSessionLaunch } from './remote-agent-session-launch'
import { unwrapRuntimeRpcResult } from './runtime-rpc-client'
import { toRuntimeWorktreeSelector } from './runtime-worktree-selector'
import { resolveWebRuntimeSessionEnvironmentId } from './web-runtime-session-workspace-routing'
import { recordWebSessionFocusIntent } from './web-session-focus-intent'
import {
  forgetWebSessionTerminalPlacement,
  recordWebSessionTerminalPlacement,
  webTerminalPlacementParentTabId
} from './web-session-terminal-placement'
import { toHostSessionTabId, toWebTerminalSurfaceTabId } from './web-terminal-surface-id'
import {
  captureRuntimeEnvironmentCall,
  captureWebSessionIntentOwner,
  isWebRuntimeSessionActive,
  matchesWebSessionIntentOwner
} from './web-runtime-session-environment'
import { refreshWebRuntimeSessionTabsSnapshot } from './web-runtime-session-snapshot'
import type {
  CreatedAgentTerminalIdentity,
  CreatedWebRuntimeSessionTerminal,
  CreateWebRuntimeSessionTerminalArgs
} from './web-runtime-session-types'
import {
  readActiveWorkspaceSelection,
  restoreActiveWorkspaceSelection,
  selectWebRuntimeSessionWorktree,
  type WebRuntimeSessionWorkspaceSelectionRollback
} from './web-runtime-session-workspace-selection'
import {
  createdTerminalLeafId,
  readCreatedAgentTerminalIdentity
} from './web-runtime-terminal-identity'
import { settleWebRuntimeTerminalPlacement } from './web-runtime-terminal-placement-settlement'

export async function createWebRuntimeSessionTerminalResult(
  args: CreateWebRuntimeSessionTerminalArgs
): Promise<CreatedWebRuntimeSessionTerminal> {
  const environmentId = resolveWebRuntimeSessionEnvironmentId(
    args.environmentId,
    useAppStore.getState().settings?.activeRuntimeEnvironmentId
  )
  if (!environmentId || !isWebRuntimeSessionActive(environmentId)) {
    return {
      outcome: {
        status: 'failed',
        message: translate(
          'auto.runtime.webRuntimeSession.remoteHostDisconnected',
          'The workspace is not connected to a remote Orca host.'
        )
      }
    }
  }
  const intentOwner = captureWebSessionIntentOwner(environmentId)
  const callEnvironment = captureRuntimeEnvironmentCall(environmentId, intentOwner.pairingRevision)

  let workspaceSelectionRollback: WebRuntimeSessionWorkspaceSelectionRollback | null = null
  if (args.selectWorktree !== false) {
    const previous = readActiveWorkspaceSelection()
    selectWebRuntimeSessionWorktree(args.worktreeId, environmentId)
    workspaceSelectionRollback = {
      previous,
      applied: {
        worktreeId: args.worktreeId,
        executionHostId: toRuntimeExecutionHostId(environmentId)
      }
    }
  }
  let hostCreated = false
  let createdTabId: string | undefined
  let createdLeafId: string | undefined
  let createdPromptDelivery: RuntimeAgentLaunchPromptDelivery | undefined
  try {
    const agent = args.launchAgent ?? args.agent
    const agentArgsOverride =
      args.agentArgs !== undefined ? args.agentArgs : args.launchConfig?.agentArgs
    if (agent) {
      // Paired panes retain the default keyboard advertisement, including on Windows clients.
      const keyboardProtocol = buildDefaultTerminalOptions().vtExtensions?.kittyKeyboard
      const keyboardOptions = createAgentSessionKeyboardOptions(keyboardProtocol)
      let legacyAlreadyPlacedInGroup = false
      // Why: structured creation cannot yet express afterTabId; keep the exact legacy placement contract until it can.
      // Why: focus belongs to the paired client; a headless execution host has no renderer to focus.
      // Why: rebuilding a prepared command through host authority can discard its embedded prompt and delivery flags.
      // Why: a spawn provenance pin has no host-authority field in this snapshot, so it forces the legacy create;
      // the sidebar only offers spawning for agents that cannot take the structured route, so no user session is
      // silently downgraded. Adding provenance to structured create must extend this contract first.
      const mustUseLegacyAgentCreate =
        args.preparedAgentCommand || args.afterTabId || args.spawnedFromPaneKey
      const hostAuthority = mustUseLegacyAgentCreate
        ? undefined
        : args.agentSessionKind === 'resume'
          ? args.providerSession
            ? async () =>
                readCreatedAgentTerminalIdentity(
                  unwrapRuntimeRpcResult(
                    await callEnvironment({
                      method: 'terminal.ensureAgentSession',
                      params: {
                        ...(await keyboardOptions(environmentId)),
                        kind: 'explicit',
                        worktree: toRuntimeWorktreeSelector(args.worktreeId),
                        agent,
                        providerSession: args.providerSession!,
                        ...(args.launchConfig?.ompResumeFilePath
                          ? { ompResumeFilePath: args.launchConfig.ompResumeFilePath }
                          : {}),
                        ...(agentArgsOverride !== undefined
                          ? { agentArgs: agentArgsOverride }
                          : {}),
                        ...(args.launchPreferences
                          ? { launchPreferences: args.launchPreferences }
                          : {}),
                        presentation: 'background'
                      },
                      timeoutMs: 15_000
                    })
                  )
                )
            : undefined
          : async () => {
              const created = await createAgentSessionCreateOperation().run(
                async (clientOperationId) =>
                  readCreatedAgentTerminalIdentity(
                    unwrapRuntimeRpcResult(
                      await callEnvironment({
                        method: 'terminal.createAgentSession',
                        params: withAgentSessionCreateOperationId(
                          {
                            ...(await keyboardOptions(environmentId)),
                            worktree: toRuntimeWorktreeSelector(args.worktreeId),
                            agent,
                            ...(args.prompt ? { prompt: args.prompt } : {}),
                            ...(args.promptDelivery ? { promptDelivery: args.promptDelivery } : {}),
                            ...(agentArgsOverride !== undefined
                              ? { agentArgs: agentArgsOverride }
                              : {}),
                            ...(args.launchPreferences
                              ? { launchPreferences: args.launchPreferences }
                              : {}),
                            ...(args.cwd ? { startupCwd: args.cwd } : {}),
                            ...(args.viewMode ? { viewMode: args.viewMode } : {}),
                            presentation: 'background'
                          },
                          clientOperationId
                        ),
                        timeoutMs: 15_000
                      })
                    )
                  )
              )
              // A host that advertised ownership but omitted the settlement may already have
              // consumed the prompt. Preserve the created identity and fail closed instead of
              // writing the same prompt through its mirrored tab.
              return args.hostAuthorityCapability && !created.promptDelivery
                ? { ...created, promptDelivery: { state: 'unknown' as const } }
                : created
            }
      const resumeHostAuthorityCapability =
        args.agentSessionKind === 'resume' ? agentResumeHostAuthorityCapability(agent) : undefined
      const created = await runRemoteAgentSessionLaunch<{
        terminal: CreatedAgentTerminalIdentity
        promptDelivery?: RuntimeAgentLaunchPromptDelivery
      }>({
        environmentId,
        ...(hostAuthority ? { hostAuthority } : {}),
        ...(args.hostAuthorityCapability || resumeHostAuthorityCapability
          ? { hostAuthorityCapability: args.hostAuthorityCapability ?? resumeHostAuthorityCapability }
          : {}),
        legacy: async () => {
          const response = await callEnvironment({
            method: 'session.tabs.createTerminal',
            params: {
              worktree: toRuntimeWorktreeSelector(args.worktreeId),
              afterTabId: args.afterTabId ? toHostSessionTabId(args.afterTabId) : undefined,
              targetGroupId: args.targetGroupId,
              command: args.command,
              cwd: args.cwd,
              ...(args.env ? { env: args.env } : {}),
              ...(args.envToDelete ? { envToDelete: args.envToDelete } : {}),
              startupCommandDelivery: args.startupCommandDelivery,
              ...(args.launchConfig ? { launchConfig: args.launchConfig } : {}),
              ...(args.launchToken ? { launchToken: args.launchToken } : {}),
              ...(args.agent ? { agent: args.agent } : {}),
              ...(args.launchAgent ? { launchAgent: args.launchAgent } : {}),
              ...(args.spawnedFromPaneKey ? { spawnedFromPaneKey: args.spawnedFromPaneKey } : {}),
              ...(args.viewMode ? { viewMode: args.viewMode } : {}),
              // Why: old hosts understand activate:false; new hosts use select/navigation for caller-local focus.
              activate: false,
              select: args.activate !== false,
              navigation: 'caller'
            },
            timeoutMs: 15_000
          })
          const legacyCreated = unwrapRuntimeRpcResult(
            response as RuntimeRpcResponse<RuntimeMobileSessionCreateTerminalResult>
          )
          legacyAlreadyPlacedInGroup = true
          return {
            terminal: {
              tabId: legacyCreated.tab.id,
              leafId: legacyCreated.tab.leafId
            }
          }
        }
      })
      hostCreated = true
      createdTabId = created.terminal.tabId
      createdPromptDelivery = created.promptDelivery
      createdLeafId = legacyAlreadyPlacedInGroup
        ? created.terminal.leafId
        : createdTerminalLeafId(created.terminal)
      if (args.targetGroupId && createdTabId && !legacyAlreadyPlacedInGroup) {
        await callEnvironment({
          method: 'session.tabs.move',
          params: {
            worktree: toRuntimeWorktreeSelector(args.worktreeId),
            tabId: createdTabId,
            targetGroupId: args.targetGroupId,
            kind: 'move-to-group'
          },
          timeoutMs: 15_000
        })
      }
    } else {
      const response = await callEnvironment({
        method: 'session.tabs.createTerminal',
        params: {
          worktree: toRuntimeWorktreeSelector(args.worktreeId),
          afterTabId: args.afterTabId ? toHostSessionTabId(args.afterTabId) : undefined,
          targetGroupId: args.targetGroupId,
          command: args.command,
          cwd: args.cwd,
          ...(args.env ? { env: args.env } : {}),
          ...(args.envToDelete ? { envToDelete: args.envToDelete } : {}),
          startupCommandDelivery: args.startupCommandDelivery,
          ...(args.launchConfig ? { launchConfig: args.launchConfig } : {}),
          ...(args.launchToken ? { launchToken: args.launchToken } : {}),
          ...(args.spawnedFromPaneKey ? { spawnedFromPaneKey: args.spawnedFromPaneKey } : {}),
          ...(args.viewMode ? { viewMode: args.viewMode } : {}),
          // Why: old hosts understand activate:false; new hosts use select/navigation for caller-local focus.
          activate: false,
          select: args.activate !== false,
          navigation: 'caller'
        },
        timeoutMs: 15_000
      })
      const created = unwrapRuntimeRpcResult(
        response as RuntimeRpcResponse<RuntimeMobileSessionCreateTerminalResult>
      )
      hostCreated = true
      createdTabId = created.tab.id
      createdLeafId = created.tab.leafId
    }
    if (args.targetGroupId && createdTabId) {
      // Why: the host drops client-minted group ids, so this client's own record is what
      // lands the mirrored tab in the requested pane under client-owned placement.
      recordWebSessionTerminalPlacement({
        environmentId,
        worktreeId: args.worktreeId,
        hostTabId: webTerminalPlacementParentTabId(createdTabId),
        groupId: args.targetGroupId
      })
    }
    if (args.activate !== false && createdTabId && matchesWebSessionIntentOwner(intentOwner)) {
      // Why: record focus intent so the reconcile follows the snapshot's active
      // tab to THIS new terminal, instead of sticky-keeping the prior tab.
      recordWebSessionFocusIntent(intentOwner, args.worktreeId, createdTabId, createdLeafId)
    }
    const placementTabId =
      createdTabId && (args.targetGroupId || args.afterTabId) ? createdTabId : undefined
    await refreshWebRuntimeSessionTabsSnapshot(environmentId, args.worktreeId, {
      expectedEnvironmentPairingRevision: intentOwner.pairingRevision,
      // Why: the publication can beat the RPC response; replay it once after caller intent exists.
      acceptCurrentSnapshot:
        Boolean(createdTabId) && (args.activate !== false || Boolean(placementTabId)),
      // Why: a placement record needs a post-create list; a deduped in-flight one can predate it.
      // Why an agent create needs it too: the launch paste binds to the PTY this create produced,
      // and joining an inventory requested before the create committed mirrors no tab/PTY for it
      // (issue #88) — the paste would then wait on a push that may never arrive.
      ...(createdTabId && (agent || placementTabId) ? { afterCurrentInFlight: true } : {})
    })
    // §7.12 S5: the host wire carries no tab marker, so it lands on the mirrored
    // local row (the index the workbench reads); later snapshots keep it.
    if (args.quickCommandLabel && createdTabId) {
      // Why the parent id: the host answers a terminal create with a `tab::leaf` surface id, while
      // the mirrored row is keyed by the parent tab. Writing the marker under the surface id left
      // the delivery marker invisible and made a second click start another agent (issue #88).
      useAppStore
        .getState()
        .setTabQuickCommandLabel(
          toWebTerminalSurfaceTabId(webTerminalPlacementParentTabId(createdTabId)),
          args.quickCommandLabel
        )
    }
    if (placementTabId) {
      await settleWebRuntimeTerminalPlacement(
        environmentId,
        args.worktreeId,
        webTerminalPlacementParentTabId(placementTabId),
        {
          groupId: args.targetGroupId,
          afterTabId: args.afterTabId,
          activate: args.activate !== false
        }
      )
    }
    return {
      outcome: { status: 'created' },
      // Why the parent id: the legacy create answers with a `tab::leaf` surface id, but every
      // consumer of `hostTabId` (paste target, mirrored marker, native-chat seed) addresses the
      // host tab the mirror is keyed by. Returning the surface id made the paste look for a PTY
      // under `web-terminal-<tab>::<leaf>` and never bind the live one (issue #88).
      ...(createdTabId
        ? { hostTabId: webTerminalPlacementParentTabId(createdTabId) }
        : {}),
      ...(createdPromptDelivery ? { promptDelivery: createdPromptDelivery } : {})
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(
      hostCreated
        ? '[web-runtime-session] terminal created but reconciliation failed:'
        : '[web-runtime-session] failed to create terminal:',
      message
    )
    if (createdTabId) {
      // Why: a record that outlives the create flow could yank a user-dragged tab back later.
      forgetWebSessionTerminalPlacement({
        environmentId,
        worktreeId: args.worktreeId,
        hostTabId: webTerminalPlacementParentTabId(createdTabId)
      })
    }
    if (!hostCreated && workspaceSelectionRollback) {
      restoreActiveWorkspaceSelection(workspaceSelectionRollback)
    }
    // Why: once the host accepted creation, reporting failure invites the user
    // to retry with a new operation ID and can duplicate a fresh agent.
    return {
      outcome: hostCreated ? { status: 'created' } : { status: 'failed', message },
      ...(createdTabId
        ? { hostTabId: webTerminalPlacementParentTabId(createdTabId) }
        : {}),
      ...(createdPromptDelivery ? { promptDelivery: createdPromptDelivery } : {})
    }
  }
}
