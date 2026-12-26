import { describe, expect, it } from 'vitest'
import {
  MENTOR_MODE_CHECKPOINT_PATH,
  MENTOR_MODE_SKILL_PATH,
  buildMentoredLaunchPrompt
} from './mentor-launch-prompt'

const base = {
  runId: 'run_123',
  peerHandle: 'term_abc',
  issueUrl: 'https://github.com/acme/web-app/issues/123',
  repoPath: '/work/acme/web-app',
  baseRef: 'main'
}

describe('buildMentoredLaunchPrompt', () => {
  it('gives the Worker the single-writer role, the Run id and the Mentor handle', () => {
    const prompt = buildMentoredLaunchPrompt({ ...base, role: 'worker' })

    expect(prompt).toContain(MENTOR_MODE_SKILL_PATH)
    expect(prompt).toContain('Worker（唯一写入者）')
    expect(prompt).toContain('Run：run_123')
    expect(prompt).toContain('对端（Mentor）句柄：term_abc')
    expect(prompt).toContain('https://github.com/acme/web-app/issues/123')
    expect(prompt).toContain('/work/acme/web-app')
    expect(prompt).toContain('main')
  })

  it('gives the Mentor the read-only role, the Run id and the Worker handle', () => {
    const prompt = buildMentoredLaunchPrompt({ ...base, role: 'mentor' })

    expect(prompt).toContain('Mentor（只读审查者，不写代码、不代交付）')
    expect(prompt).toContain('Run：run_123')
    expect(prompt).toContain('对端（Worker）句柄：term_abc')
    expect(prompt).toContain('go|revise|stop|escalate')
    expect(prompt).not.toContain('唯一写入者')
  })

  it('states the default bounds instead of asking the Worker to confirm them', () => {
    const prompt = buildMentoredLaunchPrompt({ ...base, role: 'worker' })

    expect(prompt).not.toContain('缺预算、可写根')
    expect(prompt).toContain('可写根为当前 linked worktree')
    expect(prompt).toContain('不提交、不合并、不部署')
    expect(prompt).toContain('不要为此反问')
    expect(prompt).toContain('plan-gate')
  })

  it('separates the target line from the location line', () => {
    const prompt = buildMentoredLaunchPrompt({ ...base, role: 'worker' })

    expect(prompt).toContain('issues/123；仓库 /work/acme/web-app，基线 main。')
  })

  it('asks for the goal instead of guessing when nothing is linked', () => {
    const prompt = buildMentoredLaunchPrompt({
      role: 'worker',
      runId: 'run_1',
      peerHandle: 'term_x'
    })

    expect(prompt).toContain('开工前先问我目标')
    expect(prompt).not.toContain('目标：https')
  })

  it('routes both roles through the checkpoint helper instead of hand-built mail commands', () => {
    for (const role of ['worker', 'mentor'] as const) {
      const prompt = buildMentoredLaunchPrompt({ ...base, role })
      expect(prompt).toContain(MENTOR_MODE_CHECKPOINT_PATH)
      expect(prompt).toContain('queued')
    }
  })

  it('appends a note after the template instead of replacing it', () => {
    const prompt = buildMentoredLaunchPrompt({
      ...base,
      role: 'mentor',
      note: 'keep the diff small'
    })

    expect(prompt).toContain(MENTOR_MODE_SKILL_PATH)
    expect(prompt.trimEnd().endsWith('keep the diff small')).toBe(true)
  })

  it('carries no private host, model or profile data', () => {
    const prompt = buildMentoredLaunchPrompt({
      ...base,
      role: 'worker',
      note: 'context note'
    })

    expect(prompt).not.toContain('/Users/')
    expect(prompt).not.toContain('/home/')
    expect(prompt).not.toContain('model')
    expect(prompt).not.toContain('profile')
  })
})
