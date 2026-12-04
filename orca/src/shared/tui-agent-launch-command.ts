import {
  removeOverriddenAgentSessionArgs,
  resolveAgentSessionOptionLaunch
} from './agent-session-option-launch'
import type { SessionOptionValue } from './native-chat-session-options'
import { getTuiAgentLaunchCommand, TUI_AGENT_CONFIG } from './tui-agent-config'
import {
  planAgentCliArgsSuffix,
  quoteStartupArg,
  tokenizeStartupCommand,
  type AgentStartupShell
} from './tui-agent-startup-shell'
import type { TuiAgent } from './tui-agent'

export type ResolvedAgentLaunchCommand =
  | {
      ok: true
      command: string
      commandWithoutSessionOptions: string
      appliedSessionOptions: Record<string, SessionOptionValue>
    }
  | { ok: false; error: string }

/** Tokens before `--`; everything after it is positional (a prompt may literally be `--no-daemon`). */
function optionPositionTokens(tokens: readonly string[]): readonly string[] {
  const terminator = tokens.indexOf('--')
  return terminator === -1 ? tokens : tokens.slice(0, terminator)
}

/** Add the config's mandatory args to a launch line, once, before any option terminator. */
function withRequiredLaunchArgs(
  agent: TuiAgent,
  command: string,
  shell: AgentStartupShell,
  agentArgs: string | null | undefined
): string {
  const required = TUI_AGENT_CONFIG[agent].requiredArgs?.trim()
  if (!required) {
    return command
  }
  const requiredTokens = tokenizeStartupCommand(required, shell)
  const commandTokens = tokenizeStartupCommand(command, shell)
  const argTokens = agentArgs?.trim() ? tokenizeStartupCommand(agentArgs.trim(), shell) : null
  if (!commandTokens.ok || !requiredTokens.ok || requiredTokens.tokens.length === 0) {
    return command
  }
  const present = new Set([
    ...optionPositionTokens(commandTokens.tokens),
    ...(argTokens?.ok && !commandTokens.tokens.includes('--')
      ? optionPositionTokens(argTokens.tokens)
      : [])
  ])
  // Why: a resumed/captured launch line may already carry the flag; repeating a bool flag would
  // make the "already has it" case visible in argv for a reason nobody can act on.
  if (requiredTokens.tokens.every((token) => present.has(token))) {
    return command
  }
  const terminator = commandTokens.tokens.indexOf('--')
  // Why after the executable, not at the end: a captured line can end in a subcommand or a
  // positional, and a flag after that is not reliably parsed as an option.
  if (terminator === -1) {
    const afterExecutable = commandTokens.spans[0]?.end ?? command.length
    return `${command.slice(0, afterExecutable)} ${required}${command.slice(afterExecutable)}`
  }
  // Why spliced before the terminator: appended after `--` the flag would be a positional prompt.
  const at = commandTokens.spans[terminator].start
  return `${command.slice(0, at)}${required} ${command.slice(at)}`
}

/**
 * Add the config's mandatory args to a captured or prepared line, only when it is this agent's own
 * launch line.
 *
 * Why the first-token gate: a captured `agentCommand` is normally Orca-authored, but it can also be
 * the user's command override — often a wrapper that does not accept Orca's flags. Rewriting one
 * would be worse than the shared-daemon risk this closes (#182).
 */
export function withRequiredArgsOnDefaultLaunchLine(args: {
  agent: TuiAgent
  command: string
  platform: NodeJS.Platform
  shell: AgentStartupShell
  agentArgs?: string | null
}): string {
  if (!TUI_AGENT_CONFIG[args.agent].requiredArgs?.trim()) {
    return args.command
  }
  const defaultTokens = tokenizeStartupCommand(
    getTuiAgentLaunchCommand(TUI_AGENT_CONFIG[args.agent], args.platform),
    args.shell
  )
  const commandTokens = tokenizeStartupCommand(args.command, args.shell)
  if (!defaultTokens.ok || !commandTokens.ok) {
    return args.command
  }
  // Shell chains/expansions are opaque: an option terminator may belong to another command.
  if (commandTokens.spans.some((span) => span.divergesFromShell)) {
    return args.command
  }
  if (commandTokens.tokens[0] !== defaultTokens.tokens[0]) {
    return args.command
  }
  return withRequiredLaunchArgs(args.agent, args.command, args.shell, args.agentArgs)
}

export function resolveAgentLaunchCommand(args: {
  agent: TuiAgent
  cmdOverrides: Partial<Record<TuiAgent, string>>
  platform: NodeJS.Platform
  shell: AgentStartupShell
  agentArgs?: string | null
  sessionOptions?: Record<string, SessionOptionValue>
  sessionOptionsOverrideAgentArgs?: boolean
  isRemote?: boolean
}): ResolvedAgentLaunchCommand {
  const override = args.cmdOverrides[args.agent]
  const baseCommand =
    override ||
    getTuiAgentLaunchCommand(TUI_AGENT_CONFIG[args.agent], args.platform, {
      isRemote: args.isRemote
    })
  // Wrappers own their flags; an override of the default executable still needs pane isolation.
  const command = override
    ? withRequiredArgsOnDefaultLaunchLine({
        agent: args.agent,
        command: baseCommand,
        platform: args.platform,
        shell: args.shell,
        agentArgs: args.agentArgs
      })
    : withRequiredLaunchArgs(args.agent, baseCommand, args.shell, args.agentArgs)
  const suffix = planAgentCliArgsSuffix(args.agentArgs, args.shell)
  if (!suffix.ok) {
    return suffix
  }
  const trailingTokens = args.agentArgs?.trim()
    ? tokenizeStartupCommand(args.agentArgs.trim(), args.shell)
    : { ok: true as const, tokens: [], spans: [] }
  if (!trailingTokens.ok) {
    return { ok: false, error: `CLI arguments are invalid: ${trailingTokens.error}` }
  }
  const resolvedOptions = resolveAgentSessionOptionLaunch(
    args.agent,
    args.sessionOptions,
    args.sessionOptionsOverrideAgentArgs ? [] : trailingTokens.tokens,
    !args.sessionOptionsOverrideAgentArgs
  )
  if (override && args.sessionOptionsOverrideAgentArgs) {
    const overrideTokens = tokenizeStartupCommand(override, args.shell)
    if (!overrideTokens.ok) {
      return { ok: false, error: `Agent command override is invalid: ${overrideTokens.error}` }
    }
    const commandOverrideOptions = resolveAgentSessionOptionLaunch(
      args.agent,
      args.sessionOptions,
      overrideTokens.tokens,
      false
    )
    if (
      Object.entries(resolvedOptions.appliedValues).some(
        ([key, value]) => commandOverrideOptions.appliedValues[key] !== value
      )
    ) {
      return {
        ok: false,
        error:
          'Agent command override conflicts with the requested launch preferences. Remove model or effort flags from the command override.'
      }
    }
  }
  const optionSuffix = resolvedOptions.args.map((arg) => quoteStartupArg(arg, args.shell)).join(' ')
  const commandWithoutSessionOptions = suffix.suffix ? `${command} ${suffix.suffix}` : command
  const commandWithOptions = optionSuffix ? `${command} ${optionSuffix}` : command
  const overrideTokens = args.sessionOptionsOverrideAgentArgs
    ? insertBeforeTerminator(
        removeOverriddenAgentSessionArgs(args.agent, args.sessionOptions, trailingTokens.tokens),
        resolvedOptions.args
      )
    : []
  const commandWithOverrides = overrideTokens.length
    ? `${command} ${overrideTokens.map((token) => quoteStartupArg(token, args.shell)).join(' ')}`
    : command
  return {
    ok: true,
    command: args.sessionOptionsOverrideAgentArgs
      ? commandWithOverrides
      : suffix.suffix
        ? `${commandWithOptions} ${suffix.suffix}`
        : commandWithOptions,
    commandWithoutSessionOptions,
    appliedSessionOptions: resolvedOptions.appliedValues
  }
}

function insertBeforeTerminator(tokens: readonly string[], inserted: readonly string[]): string[] {
  const terminator = tokens.indexOf('--')
  if (terminator === -1) {
    return [...tokens, ...inserted]
  }
  return [...tokens.slice(0, terminator), ...inserted, ...tokens.slice(terminator)]
}
