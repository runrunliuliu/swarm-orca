import { ORCHESTRATION_CONTRACT_VERSION } from './protocol-version'

export type OrchestrationMigrationReason =
  | 'client_contract_missing'
  | 'client_contract_unsupported'
  | 'runtime_capability_missing'
  | 'command_retired'

export const ORCHESTRATION_SKILL_COMMAND_ARGS = [
  'skills',
  'get',
  'orchestration',
  '--full'
] as const

export const ORCHESTRATION_LEGACY_RUN_ID = 'run_legacy_local'
/** Files mail sent from a terminal in no Run. Distinct from the legacy Run on purpose: rows under
 *  the legacy id read as a pre-Runs database and trigger adoption on the next open. */
export const ORCHESTRATION_UNBOUND_RUN_ID = 'run_unbound'

const ORCHESTRATION_MUTATION_METHODS = new Set([
  'orchestration.runCreate',
  'orchestration.runCreateStrict',
  'orchestration.runCreateGranted',
  'orchestration.startGrantMint',
  'orchestration.startGrantRevoke',
  'orchestration.runRetireStrict',
  'orchestration.runUse',
  'orchestration.runUnbind',
  'orchestration.send',
  'orchestration.reply',
  'orchestration.taskCreate',
  'orchestration.taskUpdate',
  'orchestration.dispatch',
  'orchestration.workerStart',
  'orchestration.workerStop',
  'orchestration.workerAbandon',
  'orchestration.workerRelease',
  'orchestration.operatorStop',
  'orchestration.operatorRelease',
  'orchestration.workerRetain',
  'orchestration.ask',
  'orchestration.gateCreate',
  'orchestration.gateResolve',
  'orchestration.reset',
  'orchestration.federationAttachStart',
  'orchestration.federationAck',
  'orchestration.federationImport',
  'orchestration.federationStop',
  'orchestration.federationRelease',
  // Native Board (issue #137). `boardInspect`/`boardExport` are deliberately absent: they create no
  // access row and no receipt (§5.4), so a durable receipt would invent an audit row a read never made
  // and let UI polling consume the bounded mutation ledger.
  'orchestration.boardPost',
  'orchestration.boardList',
  'orchestration.boardRead',
  'orchestration.boardClose',
  'orchestration.boardRevokeMember'
])

/**
 * Board methods a member Dispatch may call on its own Run (§5.1). Listed here so the strict-Run
 * admission (`rpc/strict-coordinator-request.ts`) and the RPC layer read one list instead of two.
 */
export const BOARD_MEMBER_METHODS: readonly string[] = [
  'orchestration.boardPost',
  'orchestration.boardList',
  'orchestration.boardRead'
]

export function isBoardMemberMethod(method: string): boolean {
  return BOARD_MEMBER_METHODS.includes(method)
}

/**
 * Methods whose durable receipt is an immutable *descriptor* rather than a response (§5.3).
 *
 * The mutation executor keeps the descriptor the handler recorded inside the store's transaction instead
 * of overwriting it with the returned page, and on a replay it re-invokes the handler so the page is
 * rebuilt from the descriptor and re-authorized, instead of replaying stored bytes.
 */
export function isDescriptorReceiptMutation(method: string): boolean {
  return method === 'orchestration.boardList' || method === 'orchestration.boardRead'
}

const RETIRED_ORCHESTRATION_METHODS = new Set(['orchestration.run', 'orchestration.runStop'])

export function isRetiredOrchestrationMethod(method: string): boolean {
  return RETIRED_ORCHESTRATION_METHODS.has(method)
}

export function isOrchestrationMutation(method: string, params: unknown): boolean {
  if (isRetiredOrchestrationMethod(method)) {
    return true
  }
  if (method === 'orchestration.check') {
    if (hasStringProperty(params, 'ack')) {
      return true
    }
    return !isExplicitReadOnlyCheck(params)
  }
  if (method === 'orchestration.dispatch') {
    return !hasTrueProperty(params, 'dryRun')
  }
  return ORCHESTRATION_MUTATION_METHODS.has(method)
}

export function isTerminalPromptMutation(method: string, params: unknown): boolean {
  if (method !== 'terminal.send' || !params || typeof params !== 'object') {
    return false
  }
  const value = params as Record<string, unknown>
  const client = value.client as Record<string, unknown> | undefined
  return (
    value.agentPrompt === true &&
    typeof value.text === 'string' &&
    value.text.length > 0 &&
    value.enter === true &&
    value.interrupt !== true &&
    // Same boundary as terminal.send's settled route (#586): managed prompt delivery is for
    // every non-mobile caller, not only desktop-typed ones.
    client?.type !== 'mobile'
  )
}

export function isDurableMutation(method: string, params: unknown): boolean {
  return isOrchestrationMutation(method, params) || isTerminalPromptMutation(method, params)
}

export function orchestrationSkillRecoveryData(): {
  effectsApplied: false
  guide: { topic: 'orchestration'; full: true }
  nextCommandArgs: typeof ORCHESTRATION_SKILL_COMMAND_ARGS
  nextSteps: string[]
} {
  return {
    effectsApplied: false,
    guide: { topic: 'orchestration', full: true },
    nextCommandArgs: ORCHESTRATION_SKILL_COMMAND_ARGS,
    nextSteps: [
      'Using this same Orca CLI executable, run: skills get orchestration --full',
      'Read the returned guide completely and do not retry the previous command unchanged.'
    ]
  }
}

export function orchestrationMigrationData(reason: OrchestrationMigrationReason): ReturnType<
  typeof orchestrationSkillRecoveryData
> & {
  reason: OrchestrationMigrationReason
  requiredContractVersion: number
} {
  return {
    reason,
    requiredContractVersion: ORCHESTRATION_CONTRACT_VERSION,
    ...orchestrationSkillRecoveryData()
  }
}

function isExplicitReadOnlyCheck(params: unknown): boolean {
  return (
    hasTrueProperty(params, 'peek') ||
    hasTrueProperty(params, 'all') ||
    hasFalseProperty(params, 'unread')
  )
}

function hasStringProperty(value: unknown, property: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>)[property] === 'string'
  )
}

function hasTrueProperty(value: unknown, property: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[property] === true
  )
}

function hasFalseProperty(value: unknown, property: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[property] === false
  )
}
