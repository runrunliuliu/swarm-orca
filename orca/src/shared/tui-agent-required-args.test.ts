import { describe, expect, it } from 'vitest'
import { buildAgentStartupPlan } from './tui-agent-startup'
import { tokenizeStartupCommand } from './tui-agent-startup-shell'
import { resolveTuiAgentLaunchArgs } from './tui-agent-launch-defaults'
import { withRequiredArgsOnDefaultLaunchLine } from './tui-agent-launch-command'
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

  // Why: after the option terminator the same word is a positional prompt, not a flag. Counting it
  // as supplied would drop the only thing keeping the shared daemon out of this launch.
  it('still adds the flag when the terminator makes that word positional', () => {
    expect(launchTokens({ agent: 'trae', agentDefaultArgs: { trae: '-- --no-daemon' } })).toEqual([
      'traecli',
      '--no-daemon',
      '--',
      '--no-daemon'
    ])
  })

  it('keeps required arguments when an override still uses the default executable', () => {
    expect(
      launchTokens({ agent: 'trae', cmdOverrides: { trae: 'traecli' }, agentArgs: null })
    ).toEqual(['traecli', '--no-daemon'])
  })

  it('does not duplicate required arguments supplied after a default-executable override', () => {
    expect(
      launchTokens({
        agent: 'trae',
        cmdOverrides: { trae: 'traecli' },
        agentArgs: '--no-daemon --yolo'
      })
    ).toEqual(['traecli', '--no-daemon', '--yolo'])
  })

  it('preserves wrapper-owned arguments without injecting native CLI flags', () => {
    expect(
      launchTokens({
        agent: 'trae',
        cmdOverrides: { trae: 'sh -c \'exec traecli --no-daemon "$@"\' wrapper-dispatch' },
        agentArgs: '--yolo'
      })
    ).toEqual(['sh', '-c', 'exec traecli --no-daemon "$@"', 'wrapper-dispatch', '--yolo'])
  })

  it('preserves opaque shell chains instead of injecting into a later command', () => {
    const command = 'traecli --yolo && echo -- done'
    expect(
      withRequiredArgsOnDefaultLaunchLine({
        agent: 'trae',
        command,
        platform: 'linux',
        shell: 'posix'
      })
    ).toBe(command)
    expect(
      launchTokens({ agent: 'trae', cmdOverrides: { trae: command }, agentArgs: null })
    ).toEqual(['traecli', '--yolo', '&&', 'echo', '--', 'done'])
  })

  it('does not count suffix arguments after an override option terminator as flags', () => {
    expect(
      launchTokens({
        agent: 'trae',
        cmdOverrides: { trae: 'traecli --' },
        agentArgs: '--no-daemon --yolo'
      })
    ).toEqual(['traecli', '--no-daemon', '--', '--no-daemon', '--yolo'])
  })

  // Why the captured line matters: a cold restore can relaunch a command captured before this fix,
  // so the flag has to be added there too — but only when the line is still Trae's own launch line.
  it('repairs an older captured default launch line', () => {
    expect(
      withRequiredArgsOnDefaultLaunchLine({
        agent: 'trae',
        command: 'traecli --yolo',
        platform: 'linux',
        shell: 'posix'
      })
    ).toBe('traecli --no-daemon --yolo')
  })

  it('inserts before an option terminator in a captured line', () => {
    expect(
      withRequiredArgsOnDefaultLaunchLine({
        agent: 'trae',
        command: 'traecli --yolo -- --no-daemon',
        platform: 'linux',
        shell: 'posix'
      })
    ).toBe('traecli --yolo --no-daemon -- --no-daemon')
  })

  it('leaves a user wrapper command untouched', () => {
    expect(
      withRequiredArgsOnDefaultLaunchLine({
        agent: 'trae',
        command: '/opt/bin/trae-wrapper --yolo',
        platform: 'linux',
        shell: 'posix'
      })
    ).toBe('/opt/bin/trae-wrapper --yolo')
  })

  // The reachable Trae relaunch path: a sleeping/finished pane is relaunched from this plan, so the
  // captured launch config has to carry the flag into the next start.
  it('stores the flag in the launch config a relaunch reuses', () => {
    const plan = buildAgentStartupPlan({
      agent: 'trae',
      prompt: '',
      cmdOverrides: {},
      platform: 'linux',
      allowEmptyPromptLaunch: true,
      agentArgs: '-yolo'
    })
    const captured = tokenizeStartupCommand(plan?.launchConfig.agentCommand ?? '', 'posix')
    expect(captured.ok && captured.tokens).toEqual(['traecli', '--no-daemon', '-yolo'])
  })

  it('does not add arguments to agents that declare none', () => {
    expect(launchTokens({ agent: 'codex', agentDefaultArgs: { codex: '--yolo' } })).toEqual([
      'codex',
      '--yolo'
    ])
  })
})
