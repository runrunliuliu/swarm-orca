import { bindDeferredRpcOperation, defineRpcOperation } from '../transport/rpc-operation'
import { rpcResultVariant } from '../transport/rpc-operation-result-reader'
import {
  botAgentsSchema,
  botProposalConfirmResultSchema,
  botStatusSchema,
  botTabCreateResultSchema
} from './bot-reply-schema'

/**
 * Host BOT status for the Home card. Decorative like the other per-host home
 * reads: a refused reply leaves the card hidden, so refusal is a skip.
 */
export const botStatusRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bot.status-or-skip',
    method: 'bot.status',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-status', botStatusSchema)
  })
)

/** Host BOT agent availability + quota-routing recommendation. Same skip
 *  policy as the status read; the card falls back to the status row alone. */
export const botAgentsRead = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bot.agents-or-skip',
    method: 'bot.agents',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-agents', botAgentsSchema)
  })
)

/** `bot.tab.create` for the session screen's "+" on the BOT worktree: the host
 *  owns quota routing, the bot home cwd and the cold prompt, none of which a
 *  raw session.tabs.createTerminal would apply. */
export const botTabCreate = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bot.tab-create',
    method: 'bot.tab.create',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-tab-created', botTabCreateResultSchema)
  })
)

/** Single confirm entry for a `bot-proposal` fence: save-task, new-tab and
 *  dispatch-worktree all execute on the host. A refusal throws the host's
 *  message, which the card reports inline. */
export const botProposalConfirm = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bot.proposal-confirm',
    method: 'bot.proposal.confirm',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-proposal-confirmed', botProposalConfirmResultSchema)
  })
)
