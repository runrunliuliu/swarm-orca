import { describe, expect, it } from 'vitest'
import { resolveBotLaunchTarget } from './bot-launch-target'

describe('resolveBotLaunchTarget', () => {
  it('uses the enabled default local agent', () => {
    expect(
      resolveBotLaunchTarget({ defaultTuiAgent: 'claude', detectedAgents: ['codex'] })
    ).toEqual({ kind: 'agent', agent: 'claude' })
  })

  it('falls back to the first detected enabled agent when the default is blank or disabled', () => {
    expect(
      resolveBotLaunchTarget({
        defaultTuiAgent: 'claude',
        detectedAgents: ['codex', 'gemini'],
        disabledTuiAgents: ['claude']
      })
    ).toEqual({ kind: 'agent', agent: 'codex' })
    expect(
      resolveBotLaunchTarget({ defaultTuiAgent: 'blank', detectedAgents: ['gemini'] })
    ).toEqual({ kind: 'agent', agent: 'gemini' })
  })

  it('falls back to a local shell when no agent is available', () => {
    expect(resolveBotLaunchTarget({ defaultTuiAgent: null, detectedAgents: [] })).toEqual({
      kind: 'shell'
    })
  })
})
