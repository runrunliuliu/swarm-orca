import { describe, expect, it } from 'vitest'
import {
  SWARM_COORDINATOR_SKILL_PATH,
  buildSwarmLaunchPrompt,
  launchModeBlocksCreate,
  parseSwarmMaxWorkers,
  planQuickCreateLaunchPrompt,
  resolveSwarmLaunchAuthorizationTerms
} from './swarm-launch-prompt'

describe('parseSwarmMaxWorkers', () => {
  it('accepts a positive whole number', () => {
    expect(parseSwarmMaxWorkers('4')).toBe(4)
    expect(parseSwarmMaxWorkers(' 12 ')).toBe(12)
  })

  it('rejects blank, zero, negative, fractional and non-numeric input', () => {
    for (const value of ['', '   ', '0', '-1', '4.5', 'four', '1e3', '0x10']) {
      expect(parseSwarmMaxWorkers(value), value).toBeNull()
    }
  })

  it('accepts the form cap and rejects one above it', () => {
    expect(parseSwarmMaxWorkers('1000')).toBe(1000)
    expect(parseSwarmMaxWorkers('1001')).toBeNull()
  })
})

describe('launchModeBlocksCreate', () => {
  it('blocks a swarm start with a blank, zero or fractional cap', () => {
    expect(launchModeBlocksCreate('swarm', '', true)).toBe(true)
    expect(launchModeBlocksCreate('swarm', '0', true)).toBe(true)
    expect(launchModeBlocksCreate('swarm', '2.5', true)).toBe(true)
  })

  it('allows a swarm start once the cap is a positive integer', () => {
    expect(launchModeBlocksCreate('swarm', '4', true)).toBe(false)
  })

  it('blocks a swarm start when no agent is selected', () => {
    // Why: without an agent there is no Coordinator to start, and the composer
    // must not silently fall back to the single-agent plan instead.
    expect(launchModeBlocksCreate('swarm', '4', false)).toBe(true)
  })

  it('never blocks the single-agent start, whatever the field holds', () => {
    expect(launchModeBlocksCreate('single', '', true)).toBe(false)
    expect(launchModeBlocksCreate('single', '0', true)).toBe(false)
    expect(launchModeBlocksCreate('single', '', false)).toBe(false)
  })

  it('blocks a mentored start until both Worker and Mentor are picked', () => {
    expect(launchModeBlocksCreate('mentored', '', true, false)).toBe(true)
    expect(launchModeBlocksCreate('mentored', '', false, true)).toBe(true)
    expect(launchModeBlocksCreate('mentored', '', false, false)).toBe(true)
    expect(launchModeBlocksCreate('mentored', '', true, true)).toBe(false)
  })
})

describe('buildSwarmLaunchPrompt', () => {
  it('names the skill, the work item, the repository, the base ref and the worker cap', () => {
    const prompt = buildSwarmLaunchPrompt({
      issueUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      maxWorkers: 4
    })

    expect(prompt).toContain(SWARM_COORDINATOR_SKILL_PATH)
    expect(prompt).toContain('https://github.com/acme/web-app/issues/123')
    expect(prompt).toContain('/work/acme/web-app')
    expect(prompt).toContain('main')
    expect(prompt).toContain('max_workers=4')
  })

  it('says the cap covers review, integration, nested and discussion agents', () => {
    const prompt = buildSwarmLaunchPrompt({ maxWorkers: 4 })

    expect(prompt).toContain('含审查、集成、嵌套与讨论用 agent')
  })

  it('requires the task source to be written to a file with a SHA before work starts', () => {
    const prompt = buildSwarmLaunchPrompt({ issueUrl: 'https://example.test/1', maxWorkers: 2 })

    expect(prompt).toContain('落盘为一个文件')
    expect(prompt).toContain('SHA')
  })

  it('asks for the goal instead of guessing when nothing is linked', () => {
    const prompt = buildSwarmLaunchPrompt({ maxWorkers: 4 })

    expect(prompt).toContain('开工前先问我目标')
    expect(prompt).not.toContain('目标：https')
  })

  it('appends a note after the template instead of replacing it', () => {
    const prompt = buildSwarmLaunchPrompt({
      issueUrl: 'https://example.test/1',
      maxWorkers: 4,
      note: 'focus on the cache layer'
    })

    expect(prompt).toContain(SWARM_COORDINATOR_SKILL_PATH)
    expect(prompt.trimEnd().endsWith('focus on the cache layer')).toBe(true)
  })

  it('carries no absolute host path beyond the selected repository', () => {
    const prompt = buildSwarmLaunchPrompt({ repoPath: '/work/acme/web-app', maxWorkers: 4 })

    expect(prompt).toContain('/work/acme/web-app')
    expect(prompt).not.toContain('/Users/')
    expect(prompt).not.toContain('/home/')
  })

  it('keeps the pre-terms template byte-for-byte when no terms are given', () => {
    // Why: profiles that never set launch terms must see exactly the brief they saw before
    // the setting existed, not a re-worded one.
    const prompt = buildSwarmLaunchPrompt({
      issueUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      maxWorkers: 4
    })

    expect(prompt).toBe(
      [
        `以 Swarm Coordinator 模式开始工作；先完整读取 ${SWARM_COORDINATOR_SKILL_PATH} 再动手。`,
        '目标：https://github.com/acme/web-app/issues/123；仓库 /work/acme/web-app，基线 main。',
        'max_workers=4；含审查、集成、嵌套与讨论用 agent，不另开 Run 绕过该上限。',
        '开工前先把任务源落盘为一个文件（issue 正文 + 本次授权），把路径与 SHA 报给我，并以它作为任务源。',
        '缺预算、可写根、是否允许合并或部署时先问我，不要用默认值。'
      ].join('\n')
    )
  })

  it('treats whitespace-only terms as not given', () => {
    expect(buildSwarmLaunchPrompt({ maxWorkers: 4, authorizationTerms: '  \n\t ' })).toBe(
      buildSwarmLaunchPrompt({ maxWorkers: 4 })
    )
  })

  it('turns given terms into confirmed authorizations and uncovered items into skips', () => {
    const prompt = buildSwarmLaunchPrompt({
      issueUrl: 'https://example.test/1',
      maxWorkers: 4,
      authorizationTerms: '预算 40 USD；可写根 /work/acme/web-app'
    })

    expect(prompt).toContain('本次已给定：预算 40 USD；可写根 /work/acme/web-app')
    expect(prompt).toContain('以上各项视为我已确认，不要再为它们反问。')
    expect(prompt).toContain(
      '未覆盖的授权项（缺预算、缺可写根、合并、部署、写根外写、超预算）按不授权处理：跳过并记为 blocked，继续做能做的部分。'
    )
    // Why: the ask-first line and the skip rule contradict each other for an uncovered item
    // (e.g. merge), so the terms case must not carry both.
    expect(prompt).not.toContain('缺预算、可写根、是否允许合并或部署时先问我')
  })

  it('keeps the note last, after the terms block', () => {
    const prompt = buildSwarmLaunchPrompt({
      maxWorkers: 4,
      authorizationTerms: 'budget: 40',
      note: 'focus on the cache layer'
    })

    expect(prompt.indexOf('本次已给定：budget: 40')).toBeGreaterThan(-1)
    expect(prompt.indexOf('本次已给定：budget: 40')).toBeLessThan(
      prompt.indexOf('focus on the cache layer')
    )
    expect(prompt.trimEnd().endsWith('focus on the cache layer')).toBe(true)
  })
})

describe('resolveSwarmLaunchAuthorizationTerms', () => {
  it('returns only a trimmed string, so a malformed profile keeps the default wording', () => {
    expect(resolveSwarmLaunchAuthorizationTerms('  budget: 40 \n')).toBe('budget: 40')
    expect(resolveSwarmLaunchAuthorizationTerms(undefined)).toBe('')
    expect(resolveSwarmLaunchAuthorizationTerms(null)).toBe('')
    expect(resolveSwarmLaunchAuthorizationTerms(42)).toBe('')
    expect(resolveSwarmLaunchAuthorizationTerms({ budget: 40 })).toBe('')
  })
})

describe('planQuickCreateLaunchPrompt', () => {
  const singleAgent = {
    selection: { mode: 'single' as const, maxWorkers: 4 },
    agentSelected: true,
    singleAgentPrompt: 'https://github.com/acme/web-app/issues/123',
    singleAgentDraftPrompt: 'https://github.com/acme/web-app/issues/123',
    linkedWorkItemUrl: 'https://github.com/acme/web-app/issues/123',
    repoPath: '/work/acme/web-app',
    baseRef: 'main',
    note: ''
  }

  it('keeps the single-agent delivery decision untouched', () => {
    expect(planQuickCreateLaunchPrompt(singleAgent)).toEqual({
      commandPrompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      pasteAfterReadyPrompt: null,
      deliveredPrompt: 'https://github.com/acme/web-app/issues/123',
      promptDelivery: 'draft'
    })
  })

  it('keeps the single-agent auto-submit decision when there is no draft prompt', () => {
    const plan = planQuickCreateLaunchPrompt({ ...singleAgent, singleAgentDraftPrompt: null })

    expect(plan.promptDelivery).toBe('auto-submit')
    expect(plan.commandPrompt).toBe('https://github.com/acme/web-app/issues/123')
  })

  it('submits the generated template for a swarm launch', () => {
    const plan = planQuickCreateLaunchPrompt({
      ...singleAgent,
      selection: { mode: 'swarm', maxWorkers: 4 }
    })

    expect(plan.promptDelivery).toBe('submit-after-ready')
    expect(plan.commandPrompt).toBe('')
    expect(plan.draftPrompt).toBeNull()
    expect(plan.pasteAfterReadyPrompt).toContain(SWARM_COORDINATOR_SKILL_PATH)
    expect(plan.pasteAfterReadyPrompt).toContain('max_workers=4')
    expect(plan.deliveredPrompt).toBe(plan.pasteAfterReadyPrompt)
  })

  it('carries launch terms into the swarm template when the caller passes them', () => {
    const plan = planQuickCreateLaunchPrompt({
      ...singleAgent,
      selection: { mode: 'swarm', maxWorkers: 4 },
      authorizationTerms: 'budget: 40'
    })

    expect(plan.pasteAfterReadyPrompt).toContain('本次已给定：budget: 40')
  })

  it('falls back to the single-agent path when no agent is selected', () => {
    const plan = planQuickCreateLaunchPrompt({
      ...singleAgent,
      selection: { mode: 'swarm', maxWorkers: 4 },
      agentSelected: false
    })

    expect(plan.promptDelivery).toBe('draft')
    expect(plan.pasteAfterReadyPrompt).toBeNull()
  })

  it('falls back to the single-agent path when the worker cap did not parse', () => {
    const plan = planQuickCreateLaunchPrompt({
      ...singleAgent,
      selection: { mode: 'swarm', maxWorkers: null }
    })

    expect(plan.promptDelivery).toBe('draft')
    expect(plan.pasteAfterReadyPrompt).toBeNull()
  })

  it('defers every prompt for a mentored launch — the pair prompts need the Run id', () => {
    const plan = planQuickCreateLaunchPrompt({
      ...singleAgent,
      selection: {
        mode: 'mentored',
        maxWorkers: null,
        mentored: { mentorAgent: 'codex', layout: 'split' }
      }
    })

    expect(plan).toEqual({
      commandPrompt: '',
      draftPrompt: null,
      pasteAfterReadyPrompt: null,
      deliveredPrompt: '',
      promptDelivery: 'submit-after-ready'
    })
  })

  it('falls back to the single-agent path for mentored mode without a Mentor', () => {
    const plan = planQuickCreateLaunchPrompt({
      ...singleAgent,
      selection: {
        mode: 'mentored',
        maxWorkers: null,
        mentored: { mentorAgent: null, layout: 'split' }
      }
    })

    expect(plan.promptDelivery).toBe('draft')
    expect(plan.pasteAfterReadyPrompt).toBeNull()
  })
})
