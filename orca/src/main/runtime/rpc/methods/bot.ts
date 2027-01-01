import { randomUUID } from 'node:crypto'
import { BrowserWindow, ipcMain } from 'electron'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import {
  BotContextParams,
  BotProposalConfirmParams,
  BotTabCreateParams,
  BotTabIdParams,
  BotTabRelayParams,
  BotWorkspaceParams
} from '../../../../shared/rpc-contract/bot-params'
import type {
  BotAgentsResult,
  BotEventFrame,
  BotProposalConfirmResult,
  BotStatusResult,
  BotTabActionResult
} from '../../../../shared/bot-remote'
import type { AgentLaunchResult } from '../../../../shared/agent-launch-intent'
import type { AgentLaunchParams } from '../../../../shared/rpc-contract/agent-launch-params'
import type { BotContextAction } from '../../../../shared/bot-context'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import {
  filterEnabledTuiAgents,
  isTuiAgentEnabled,
  pickTuiAgent
} from '../../../../shared/tui-agent-selection'
import { rankCandidates } from '../../../../shared/agent-quota-ranker'
import { quotaRoutingCandidateLaunchModel } from '../../../../shared/quota-routing-launch-model'
import { canDispatch, dispatchBotWorktree, resolveBotRepo } from '../../../../shared/bot-dispatch'
import type {
  RoutingDecisionSnapshot,
  TaskTier
} from '../../../../shared/agent-quota-routing-types'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { onBotContextChanged, runBotContextAction } from '../../../bot-context-service'
import { getBotBriefingService, onBotBriefingChanged } from '../../../ipc/bot-briefing'
import { getInstalledAgentQuotaRoutingService } from '../../../quota-routing/service'
import { detectInstalledAgentsWithShellPathHydration } from '../../../preflight/agent-detection'
import { AGENT_LAUNCH_METHODS } from './agent-launch'
import {
  eraseRpcMethods,
  defineMethod,
  defineStreamingMethod,
  InvalidArgumentError,
  type RpcContext
} from '../core'

const BOT_TAB_CREATE_TIMEOUT_MS = 15_000
const BOT_TAB_RESTART_TIMEOUT_MS = 60_000
const BOT_TAB_RELAY_TIMEOUT_MS = 180_000
const BOT_TAB_CLOSE_TIMEOUT_MS = 15_000
const BOT_WORKTREE_SELECTOR = `id:${BOT_WORKTREE_ID}`
// The renderer uses this pseudo tab id for workspace-global reads (cold prompt);
// it never names a real session file, so remote callers get the same exemption
// for the non-mutating kinds the launch flow actually issues.
const BOT_GLOBAL_TAB_ID = 'new'
const BOT_GLOBAL_TAB_ACTIONS = new Set(['cold', 'status'])

type BotTabCreateParamsParsed = {
  tabId?: string
  prompt?: string
  agent?: TuiAgent
  cwd?: string
}

type BotRendererReply = {
  status?: string
  tabId?: string
  detail?: string
  reason?: string
  error?: string
}

/** Validates tabId against the BOT workspace and returns the canonical parent
 *  BOT tab id: agent-session tabs bind under their own id, terminal leaves
 *  under parentTabId, and remote callers may send either. */
async function assertBotTab(runtime: OrcaRuntimeService, tabId: string): Promise<string> {
  const snapshot = await runtime.listMobileSessionTabs(BOT_WORKTREE_SELECTOR)
  const match = snapshot.tabs.find(
    (tab) => tab.id === tabId || ('parentTabId' in tab && tab.parentTabId === tabId)
  )
  if (!match) {
    throw new InvalidArgumentError('tabId does not belong to the BOT workspace')
  }
  return 'parentTabId' in match && match.parentTabId ? match.parentTabId : match.id
}

function firstBotWindow(): BrowserWindow | null {
  return BrowserWindow.getAllWindows().find((window) => !window.isDestroyed()) ?? null
}

/** Request/reply relay into the desktop renderer, which owns the BOT launch
 *  flows (quota routing, launch info, relay state machine). Returns null when
 *  no renderer window exists so callers can pick a headless fallback. */
async function requestBotRendererAction(
  channel: string,
  replyChannel: string,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<BotRendererReply | null> {
  const win = firstBotWindow()
  if (!win) {
    return null
  }
  const requestId = randomUUID()
  return await new Promise<BotRendererReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      ipcMain.removeListener(replyChannel, handler)
      reject(new Error('BOT renderer request timed out'))
    }, timeoutMs)
    const handler = (
      event: Electron.IpcMainEvent,
      response: { requestId: string } & BotRendererReply
    ): void => {
      if (event.sender !== win.webContents || response.requestId !== requestId) {
        return
      }
      clearTimeout(timer)
      ipcMain.removeListener(replyChannel, handler)
      resolve(response)
    }
    ipcMain.on(replyChannel, handler)
    win.webContents.send(channel, { requestId, ...payload })
  })
}

function replyToTabActionResult(reply: BotRendererReply): BotTabActionResult {
  if (reply.error) {
    return { status: 'failed', detail: reply.error }
  }
  if (reply.status === 'created' && reply.tabId) {
    return { status: 'created', tabId: reply.tabId }
  }
  if (reply.status === 'ok') {
    return { status: 'ok', ...(reply.tabId ? { tabId: reply.tabId } : {}) }
  }
  if (reply.status === 'unavailable') {
    return { status: 'unavailable', ...(reply.detail ? { detail: reply.detail } : {}) }
  }
  if (reply.status === 'task-conflict') {
    return { status: 'task-conflict' }
  }
  return {
    status: 'failed',
    ...(reply.reason ? { reason: reply.reason } : {}),
    ...(reply.detail ? { detail: reply.detail } : {})
  }
}

/** Headless BOT tab creation for hosts without a desktop renderer: goes through
 *  the same runtime-owned mobile session terminal path paired clients already
 *  use, with the BOT workspace launch scope added by the runtime guards. */
async function createBotTabHeadless(
  runtime: OrcaRuntimeService,
  params: BotTabCreateParamsParsed
): Promise<{ tabId: string }> {
  const settings = runtime.getClientSettings()
  const detected = (await detectInstalledAgentsWithShellPathHydration()).filter(isTuiAgent)
  const agent =
    params.agent ??
    pickTuiAgent(settings.defaultTuiAgent ?? null, detected, settings.disabledTuiAgents)
  const directories = await runtime.getBotWorkspaceDirectories().catch(() => null)
  const cwd = params.cwd ?? directories?.botCwd
  const result = await runtime.createMobileSessionTerminal(BOT_WORKTREE_SELECTOR, {
    ...(agent ? { agent } : {}),
    ...(params.prompt ? { agentPrompt: params.prompt } : {}),
    ...(cwd ? { cwd } : {}),
    activate: false
  })
  return { tabId: result.tab.parentTabId || result.tab.id }
}

/** Shared BOT tab creation for `bot.tab.create` and proposal confirms: prefer
 *  the desktop renderer's full launch flow, fall back to runtime-owned
 *  creation when no window exists. */
async function createBotTabForHost(
  params: BotTabCreateParamsParsed,
  ctx: RpcContext
): Promise<{ tabId: string }> {
  const { runtime } = ctx
  if (params.tabId) {
    await assertBotTab(runtime, params.tabId)
  }
  const reply = await requestBotRendererAction(
    'bot:requestTabCreate',
    'bot:tabCreateReply',
    {
      ...(params.prompt ? { prompt: params.prompt } : {}),
      ...(params.agent ? { agent: params.agent } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {})
    },
    BOT_TAB_CREATE_TIMEOUT_MS
  )
  if (reply === null) {
    return createBotTabHeadless(runtime, params)
  }
  if (reply.error) {
    throw new Error(reply.error)
  }
  // The renderer bridge replies {tabId} on success; `status` is informational.
  if (reply.tabId) {
    return { tabId: reply.tabId }
  }
  if (reply.status === 'unavailable') {
    throw new Error(reply.detail ?? 'No usable BOT agent is available on this host')
  }
  throw new Error(reply.detail ?? reply.reason ?? 'BOT tab creation failed')
}

async function recommendBotLaunch(
  tier: TaskTier,
  detected: ReadonlySet<TuiAgent>,
  disabled: Iterable<unknown> | null | undefined
): Promise<{ agent: TuiAgent; model: string | null } | null> {
  const options = { taskTier: tier, mode: 'advisory' as const }
  const service = getInstalledAgentQuotaRoutingService()
  const decision: RoutingDecisionSnapshot = service
    ? await service.recommend(options)
    : rankCandidates({ pools: [], candidates: [], poolSnapshots: {}, ...options })
  for (const candidate of decision.rankedCandidates) {
    if (!candidate.eligible || !isTuiAgent(candidate.agent)) {
      continue
    }
    if (!detected.has(candidate.agent) || !isTuiAgentEnabled(candidate.agent, disabled)) {
      continue
    }
    return {
      agent: candidate.agent,
      model: quotaRoutingCandidateLaunchModel(candidate.agent, candidate) || null
    }
  }
  return null
}

export const BOT_METHODS = [
  defineMethod({
    name: 'bot.context',
    params: BotContextParams,
    handler: async (params, { runtime }) => {
      const botTabId =
        params.tabId === BOT_GLOBAL_TAB_ID && BOT_GLOBAL_TAB_ACTIONS.has(params.action.kind)
          ? params.tabId
          : await assertBotTab(runtime, params.tabId)
      return runBotContextAction(botTabId, params.action)
    }
  }),
  defineMethod({
    name: 'bot.tab.create',
    params: BotTabCreateParams,
    handler: async (params, ctx) => createBotTabForHost(params, ctx)
  }),
  defineMethod({
    name: 'bot.tab.restart',
    params: BotTabIdParams,
    handler: async (params, { runtime }) => {
      const botTabId = await assertBotTab(runtime, params.tabId)
      const reply = await requestBotRendererAction(
        'bot:requestTabRestart',
        'bot:tabRestartReply',
        { tabId: botTabId },
        BOT_TAB_RESTART_TIMEOUT_MS
      )
      if (reply === null) {
        throw new Error('host-renderer-unavailable')
      }
      return replyToTabActionResult(reply)
    }
  }),
  defineMethod({
    name: 'bot.tab.relay',
    params: BotTabRelayParams,
    handler: async (params, { runtime }) => {
      const botTabId = await assertBotTab(runtime, params.tabId)
      const reply = await requestBotRendererAction(
        'bot:requestTabRelay',
        'bot:tabRelayReply',
        {
          tabId: botTabId,
          ...(params.agent ? { agent: params.agent } : {}),
          ...(params.closeSource !== undefined ? { closeSource: params.closeSource } : {})
        },
        BOT_TAB_RELAY_TIMEOUT_MS
      )
      if (reply === null) {
        throw new Error('host-renderer-unavailable')
      }
      return replyToTabActionResult(reply)
    }
  }),
  defineMethod({
    name: 'bot.tab.close',
    params: BotTabIdParams,
    handler: async (params, { runtime }) => {
      const botTabId = await assertBotTab(runtime, params.tabId)
      const reply = await requestBotRendererAction(
        'bot:requestTabClose',
        'bot:tabCloseReply',
        { tabId: botTabId },
        BOT_TAB_CLOSE_TIMEOUT_MS
      )
      if (reply === null) {
        // Headless hosts own no renderer relay: snapshot context best-effort,
        // then retire the tab through the runtime session-tab path.
        await runBotContextAction(botTabId, { kind: 'snapshot' }).catch(() => {})
        await runtime.closeMobileSessionTab(BOT_WORKTREE_SELECTOR, botTabId)
        return { status: 'ok', tabId: botTabId }
      }
      return replyToTabActionResult(reply)
    }
  }),
  defineMethod({
    name: 'bot.status',
    params: null,
    handler: async (_params, { runtime }): Promise<BotStatusResult> => {
      const snapshot = await runtime.listMobileSessionTabs(BOT_WORKTREE_SELECTOR)
      const tabs = snapshot.tabs.filter(
        (tab) => tab.type === 'agent-session' || tab.type === 'terminal'
      )
      // botContext bindings key on the parent BOT tab id: agent-session tabs
      // bind under their own id, terminal leaves under parentTabId.
      const contextTabIds = [
        ...new Set(
          tabs.flatMap((tab) => (tab.type === 'terminal' ? [tab.parentTabId, tab.id] : [tab.id]))
        )
      ]
      const contextByTabId = new Map<
        string,
        Awaited<ReturnType<typeof runBotContextAction>>
      >()
      await Promise.all(
        contextTabIds.map(async (tabId) => {
          try {
            contextByTabId.set(tabId, await runBotContextAction(tabId, { kind: 'status' }))
          } catch {
            // A missing session file is an empty context, not an error.
          }
        })
      )
      return {
        worktreeId: BOT_WORKTREE_ID,
        activeTabId: snapshot.activeTabId,
        tabs: tabs.map((tab) => {
          const context =
            tab.type === 'terminal'
              ? (contextByTabId.get(tab.parentTabId) ?? contextByTabId.get(tab.id))
              : contextByTabId.get(tab.id)
          return {
            tabId: tab.id,
            kind: tab.type === 'agent-session' ? ('agent-session' as const) : ('terminal' as const),
            title: tab.title || null,
            agent:
              tab.type === 'agent-session'
                ? tab.agent
                : tab.type === 'terminal'
                  ? (tab.launchAgent ?? null)
                  : null,
            model: tab.type === 'terminal' ? (tab.agentStatus?.model ?? null) : null,
            state: tab.type === 'terminal' ? (tab.agentStatus?.state ?? null) : null,
            isActive: tab.isActive,
            task: context?.current ?? null
          }
        })
      }
    }
  }),
  defineMethod({
    name: 'bot.agents',
    params: null,
    handler: async (_params, { runtime }): Promise<BotAgentsResult> => {
      const settings = runtime.getClientSettings()
      const detectedIds = await detectInstalledAgentsWithShellPathHydration()
      const detected = detectedIds.filter(isTuiAgent)
      const detectedSet = new Set<TuiAgent>(detected)
      const agents = filterEnabledTuiAgents(detected, settings.disabledTuiAgents)
      const defaultAgent = pickTuiAgent(
        settings.defaultTuiAgent ?? null,
        detected,
        settings.disabledTuiAgents
      )
      const heavy = await recommendBotLaunch('heavy', detectedSet, settings.disabledTuiAgents)
      if (heavy) {
        return {
          agents,
          defaultAgent,
          recommended: { tier: 'heavy', agent: heavy.agent, model: heavy.model },
          degradedReason: null
        }
      }
      const standard = await recommendBotLaunch(
        'standard',
        detectedSet,
        settings.disabledTuiAgents
      )
      return {
        agents,
        defaultAgent,
        recommended: standard
          ? { tier: 'standard', agent: standard.agent, model: standard.model }
          : null,
        degradedReason: standard ? null : 'no-eligible-candidate'
      }
    }
  }),
  defineMethod({
    name: 'bot.workspace',
    params: BotWorkspaceParams,
    handler: async (params, { runtime }) => {
      return runtime.getBotWorkspaceDirectories(params?.configuredBotCwd)
    }
  }),
  defineMethod({
    name: 'bot.briefing.get',
    params: null,
    handler: async () => {
      return getBotBriefingService()?.getLatest() ?? null
    }
  }),
  defineMethod({
    name: 'bot.briefing.refresh',
    params: null,
    handler: async () => {
      const service = getBotBriefingService()
      if (!service) {
        throw new Error('bot briefing service unavailable')
      }
      return service.generate()
    }
  }),
  defineMethod({
    name: 'bot.proposal.confirm',
    params: BotProposalConfirmParams,
    handler: async (params, ctx): Promise<BotProposalConfirmResult> => {
      const { runtime } = ctx
      const botTabId = await assertBotTab(runtime, params.tabId)
      const proposal = params.proposal
      if (proposal.kind === 'save-task') {
        const context = await runBotContextAction(botTabId, {
          kind: 'create',
          title: proposal.title,
          ...(proposal.goal ? { goal: proposal.goal } : {})
        })
        return { kind: 'save-task', context }
      }
      if (proposal.kind === 'new-tab') {
        const created = await createBotTabForHost(
          proposal.topic ? { prompt: proposal.topic } : {},
          ctx
        )
        return { kind: 'new-tab', tabId: created.tabId }
      }
      // dispatch-worktree: the host resolves the repo and launches through the
      // same agent.launch method a paired client would call directly.
      const repos = runtime.listRepos()
      const repo = params.repoId
        ? (repos.find((entry) => entry.id === params.repoId && canDispatch(entry)) ?? null)
        : resolveBotRepo(repos, proposal.repo)
      if (!repo) {
        throw new InvalidArgumentError('Unknown or non-dispatchable repository')
      }
      const agentLaunch = eraseRpcMethods(AGENT_LAUNCH_METHODS).find(
        (method) => method.name === 'agent.launch'
      )
      if (!agentLaunch) {
        throw new Error('agent.launch unavailable')
      }
      const result = await dispatchBotWorktree(
        proposal,
        {
          agent: params.agent ?? 'codex',
          ...(params.model ? { model: params.model } : {}),
          link: params.link ?? true
        },
        {
          repo,
          context: (action: BotContextAction) => runBotContextAction(botTabId, action),
          launch: (launchParams: AgentLaunchParams) =>
            // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: erasure types handler params as `never`; AgentLaunchParams is the parsed shape the agent.launch schema produces.
            agentLaunch.handler(launchParams as never, ctx) as Promise<AgentLaunchResult>
        }
      )
      return { kind: 'dispatch-worktree', result }
    }
  }),
  defineStreamingMethod({
    name: 'bot.events.subscribe',
    params: null,
    handler: async (_params, { runtime, connectionId, requestId, signal }, emit) => {
      let released = false
      const subscriptionId = requestId
        ? `bot.events:${connectionId ?? 'local'}:${requestId}`
        : null
      const release = (): void => {
        if (released) {
          return
        }
        released = true
        stopContext()
        stopBriefing()
        signal?.removeEventListener('abort', release)
        if (subscriptionId) {
          runtime.cleanupSubscription(subscriptionId)
        }
        emit({ type: 'end' })
      }
      const stopContext = onBotContextChanged((tabId) => {
        if (!released) {
          emit({ type: 'bot-context-changed', tabId } satisfies BotEventFrame)
        }
      })
      const stopBriefing = onBotBriefingChanged((event) => {
        if (!released) {
          emit({ type: 'bot-briefing-changed', ...event } satisfies BotEventFrame)
        }
      })
      if (subscriptionId) {
        runtime.registerSubscriptionCleanup(subscriptionId, release, connectionId)
      }
      // Why: register before any await so a disconnect during setup still finds
      // the stream; the handler returns and the subscription keeps emitting.
      if (signal?.aborted) {
        release()
        return
      }
      signal?.addEventListener('abort', release, { once: true })
    }
  })
]
