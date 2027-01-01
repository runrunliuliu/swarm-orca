import type { RpcRequest, RpcResponse } from './mock-server-rpc-handlers'

// Why: the Home BOT card and the BOT session screen read `bot.status` /
// `bot.agents`; without handlers the card stays hidden and "+" fails, so the
// mock cannot demo the paired-BOT surface at all.
const BOT_PARENT_TAB_ID = 'bot-tab-1'
const BOT_LEAF_ID = 'b07ac10b-58cc-4372-a567-0e02b2c3d479'
const BOT_SURFACE_TAB_ID = `${BOT_PARENT_TAB_ID}::${BOT_LEAF_ID}`

function botStatusResult() {
  return {
    worktreeId: '__orca_bot__',
    activeTabId: BOT_SURFACE_TAB_ID,
    tabs: [
      {
        tabId: BOT_SURFACE_TAB_ID,
        kind: 'terminal',
        title: 'Claude',
        agent: 'claude',
        model: 'claude-opus-4-5',
        state: 'working',
        isActive: true,
        task: {
          taskId: '20260101-abcd-1234',
          title: 'Fix login redirect loop',
          status: 'in_progress',
          updatedAt: Date.now()
        }
      }
    ]
  }
}

function botAgentsResult() {
  return {
    agents: ['claude', 'codex'],
    defaultAgent: 'claude',
    recommended: { tier: 'heavy', agent: 'claude', model: 'claude-opus-4-5' },
    degradedReason: null
  }
}

/** Handles the `bot.*` methods the mobile BOT surface calls. Returns false for
 *  methods it does not own, like the other fixture handlers. */
export function handleMockBotRequest(
  request: RpcRequest,
  respond: (response: RpcResponse) => void,
  success: (id: string, result: unknown, streaming?: boolean) => RpcResponse
): boolean {
  switch (request.method) {
    case 'bot.status':
      respond(success(request.id, botStatusResult()))
      return true
    case 'bot.agents':
      respond(success(request.id, botAgentsResult()))
      return true
    case 'bot.tab.create':
      respond(success(request.id, { tabId: BOT_PARENT_TAB_ID }))
      return true
    case 'bot.proposal.confirm':
      respond(success(request.id, { kind: 'save-task', context: null }))
      return true
    case 'bot.tab.close':
    case 'bot.tab.restart':
    case 'bot.tab.relay':
      respond(success(request.id, { status: 'ok', tabId: BOT_PARENT_TAB_ID }))
      return true
    default:
      return false
  }
}
