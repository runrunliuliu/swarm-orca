import { describe, expect, it } from 'vitest'
import { buildAgentStartupPlan } from './tui-agent-startup'
import { tokenizeStartupCommand } from './tui-agent-startup-shell'
import { resolveTuiAgentLaunchArgs } from './tui-agent-launch-defaults'
import type { TuiAgent } from './tui-agent'

function launchTokens(args: {
  agent: TuiAgent
  agentDefaultArgs?: Partial<Record<TuiAgent, string>> | null
  cmdOverrides?: Partial<Record<TuiAgent, string>>
  agentArgs?: string | null
}): string[] {
  const agentArgs =
    args.agentArgs !== undefined
      ? args.agentArgs
      : resolveTuiAgentLaunchArgs(args.agent, args.agentDefaultArgs)
  const plan = buildAgentStartupPlan({
    agent: args.agent,
    prompt: '',
    cmdOverrides: args.cmdOverrides ?? {},
    platform: 'linux',
    allowEmptyPromptLaunch: true,
    agentArgs
  })
  const tokenized = tokenizeStartupCommand(plan?.launchCommand ?? '', 'posix')
  if (!tokenized.ok) {
    throw new Error(`unexpected tokenization failure: ${tokenized.error}`)
  }
  return tokenized.tokens
}

describe('Trae launch line keeps its session identity local (#182)', () => {
  // Why: Trae 0.219 auto-starts a shared `app-server` daemon that freezes the first pane's
  // `ORCA_*` identity, so every later session's hooks report another workspace's dead pane.
  // `--no-daemon` is what the supervised worker path already passes for the same reason.
  it('passes --no-daemon with the shipped YOLO defaults', () => {
    expect(launchTokens({ agent: 'trae' })).toEqual(['traecli', '--no-daemon', '--yolo'])
  })

  it('passes --no-daemon when the user chose manual permissions', () => {
    expect(launchTokens({ agent: 'trae', agentDefaultArgs: { trae: '' } })).toEqual([
      'traecli',
      '--no-daemon'
    ])
  })

  it('passes --no-daemon with user arguments appended after it', () => {
    expect(
      launchTokens({ agent: 'trae', agentDefaultArgs: { trae: '--yolo --model gpt-5.5' } })
    ).toEqual(['traecli', '--no-daemon', '--yolo', '--model', 'gpt-5.5'])
  })

  it('does not repeat the flag when the configured arguments already carry it', () => {
    expect(
      launchTokens({ agent: 'trae', agentDefaultArgs: { trae: '--no-daemon --yolo' } })
    ).toEqual(['traecli', '--no-daemon', '--yolo'])
  })

  it('leaves an explicit command override untouched', () => {
    expect(
      launchTokens({ agent: 'trae', cmdOverrides: { trae: 'traecli' }, agentArgs: null })
    ).toEqual(['traecli'])
  })

  it('does not add arguments to agents that declare none', () => {
    expect(launchTokens({ agent: 'codex', agentDefaultArgs: { codex: '--yolo' } })).toEqual([
      'codex',
      '--yolo'
    ])
  })
})
