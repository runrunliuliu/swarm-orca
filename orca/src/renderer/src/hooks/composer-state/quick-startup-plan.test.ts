import { describe, expect, it } from 'vitest'
import { getDefaultSettings } from '../../../../shared/constants'
import { buildQuickComposerStartup } from './quick-startup-plan'

const base = {
  agent: 'claude' as const,
  settings: null,
  repoConnectionId: null,
  platform: 'darwin' as const,
  shell: 'posix' as const,
  isRemote: false,
  telemetrySource: undefined
}

describe('buildQuickComposerStartup launch mode', () => {
  it('keeps the single-agent command prompt and its draft apart', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      prompt: 'Complete https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'single', maxWorkers: 4 }
    })

    expect(startup.creationPrompt).toBe('Complete https://github.com/acme/web-app/issues/123')
    expect(startup.launchDraftPrompt).toBe('https://github.com/acme/web-app/issues/123')
    expect(startup.deliveredPrompt).toBe('https://github.com/acme/web-app/issues/123')
    expect(startup.promptDelivery).toBe('draft')
  })

  it('keeps auto-submit for a single agent with no draft', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      prompt: 'fix the cache key',
      draftPrompt: null,
      launch: { mode: 'single', maxWorkers: 4 }
    })

    expect(startup.promptDelivery).toBe('auto-submit')
    expect(startup.creationPrompt).toBe('fix the cache key')
  })

  it('launches a Coordinator clean and hands the brief to the post-create paste', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'codex',
      prompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'swarm', maxWorkers: 4 },
      linkedWorkItemUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      note: ''
    })

    expect(startup.promptDelivery).toBe('submit-after-ready')
    expect(startup.launchDraftPrompt).toBeNull()
    expect(startup.creationPrompt).toContain('max_workers=4')
    expect(startup.startupPlan?.draftPrompt).toBe(startup.creationPrompt)
    // Why: the backend must not spawn the agent with the brief on its command line, so the
    // renderer owns startup and the paste delivery.
    expect(startup.startupPlan?.launchCommand).not.toContain('max_workers')
    expect(startup.backendStartup).toBeUndefined()
  })

  it('carries the Coordinator brief as a submitted pi prefill instead of a paste', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'pi',
      prompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'swarm', maxWorkers: 4 },
      linkedWorkItemUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      note: ''
    })

    // Why: #54 — paste-after-ready never reached pi, so the brief must ride the prefill env
    // with the extension's submit flag, i.e. the launch itself delivers and submits it.
    expect(startup.promptDelivery).toBe('auto-submit')
    expect(startup.creationPrompt).toContain('max_workers=4')
    expect(startup.startupPlan?.draftPrompt).toBeUndefined()
    expect(startup.startupPlan?.env).toEqual({
      ORCA_PI_PREFILL: startup.creationPrompt,
      ORCA_PI_PREFILL_SUBMIT: '1'
    })
    expect(startup.startupPlan?.launchCommand).toContain(
      'unset ORCA_PI_PREFILL ORCA_PI_PREFILL_SUBMIT'
    )
    // Why: nothing is left for the renderer to paste, so the backend spawns the pane with
    // this env and the extension starts the turn.
    expect(startup.backendStartup?.env).toEqual(startup.startupPlan?.env)
  })

  it('carries the saved launch terms from settings into the Coordinator brief', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'codex',
      settings: { ...getDefaultSettings('/tmp'), swarmLaunchTerms: 'budget: 40' },
      prompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'swarm', maxWorkers: 4 },
      linkedWorkItemUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      note: ''
    })

    expect(startup.creationPrompt).toContain('本次已给定：budget: 40')
  })

  it('carries the structured terms instead of the legacy text once they exist', () => {
    const settings = getDefaultSettings('/tmp')
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'codex',
      settings: {
        ...settings,
        swarmLaunchTerms: 'budget: 40',
        swarmLaunchTermsStructured: {
          version: 1,
          budget: { mode: 'usd', usd: 40 },
          deadline: '',
          attemptsPerTask: 2,
          writableRoots: { devWorktree: '', evidenceArchive: '', ledger: '', extra: [] },
          permissions: {
            deliver: 'allow',
            openPullRequest: 'unset',
            merge: 'unset',
            mergeTargetBranch: '',
            publishControlPlane: 'unset',
            switchControlPlanePointer: 'unset',
            restartService: 'unset',
            startIsolatedDevRuntime: 'unset',
            productionRuntimeContrast: 'unset'
          },
          supplement: ''
        }
      },
      prompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'swarm', maxWorkers: 4 },
      linkedWorkItemUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      note: ''
    })

    expect(startup.creationPrompt).toContain('预算：USD 40.00 上限')
    expect(startup.creationPrompt).toContain('每 Task 尝试上限：2 次（含首次尝试）')
    expect(startup.creationPrompt).not.toContain('budget: 40')
  })

  it('keeps the default brief when settings hold no launch terms', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'codex',
      settings: getDefaultSettings('/tmp'),
      prompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'swarm', maxWorkers: 4 },
      linkedWorkItemUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      note: ''
    })

    expect(startup.creationPrompt).not.toContain('本次已给定')
    expect(startup.creationPrompt).toContain('缺预算、可写根、是否允许合并或部署时先问我')
  })

  it('keeps the paste path for pi when status hooks are off, since nothing consumes the flag', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'pi',
      settings: { ...getDefaultSettings('/tmp'), agentStatusHooksEnabled: false },
      prompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'swarm', maxWorkers: 4 },
      linkedWorkItemUrl: 'https://github.com/acme/web-app/issues/123',
      repoPath: '/work/acme/web-app',
      baseRef: 'main',
      note: ''
    })

    // Why: the managed extension is not installed with hooks off, so auto-submit would drop
    // the brief with no paste fallback — the exact #54 symptom.
    expect(startup.promptDelivery).toBe('submit-after-ready')
    expect(startup.startupPlan?.draftPrompt).toBe(startup.creationPrompt)
    expect(startup.startupPlan?.env).not.toHaveProperty('ORCA_PI_PREFILL_SUBMIT')
  })

  it('keeps the single-agent pi draft seed-only, with no submit flag', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'pi',
      prompt: 'https://github.com/acme/web-app/issues/123',
      draftPrompt: 'https://github.com/acme/web-app/issues/123',
      launch: { mode: 'single', maxWorkers: 4 }
    })

    expect(startup.promptDelivery).toBe('draft')
    expect(startup.startupPlan?.env).toEqual({ ORCA_PI_PREFILL: startup.launchDraftPrompt })
    expect(startup.startupPlan?.env).not.toHaveProperty('ORCA_PI_PREFILL_SUBMIT')
  })
})

describe('buildQuickComposerStartup recommended modelOverride', () => {
  it('injects model into sessionOptions and launch command when agent matches', () => {
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'codex',
      modelOverride: { agent: 'codex', model: 'gpt-6.2-sol' },
      prompt: '',
      draftPrompt: null
    })

    expect(startup.startupPlan?.sessionOptions).toEqual({ model: 'gpt-6.2-sol' })
    expect(startup.startupPlan?.launchCommand).toContain("'-m' 'gpt-6.2-sol'")
  })

  it('skips modelOverride when agent mismatches or model is default', () => {
    const mismatched = buildQuickComposerStartup({
      ...base,
      agent: 'claude',
      modelOverride: { agent: 'codex', model: 'gpt-6.2-sol' },
      prompt: '',
      draftPrompt: null
    })
    expect(mismatched.startupPlan?.sessionOptions).toBeUndefined()
    expect(mismatched.startupPlan?.launchCommand).not.toContain('gpt-6.2-sol')

    const defaultProfile = buildQuickComposerStartup({
      ...base,
      agent: 'codex',
      modelOverride: { agent: 'codex', model: 'default' },
      prompt: '',
      draftPrompt: null
    })
    expect(defaultProfile.startupPlan?.sessionOptions).toBeUndefined()
    expect(defaultProfile.startupPlan?.launchCommand).not.toContain('-m default')
  })

  it('keeps explicit -m in agentDefaultArgs taking precedence over recommended modelOverride', () => {
    const settings = {
      ...getDefaultSettings('/tmp'),
      agentDefaultArgs: { codex: '-m user-pinned-model' }
    }
    const startup = buildQuickComposerStartup({
      ...base,
      agent: 'codex',
      settings,
      modelOverride: { agent: 'codex', model: 'gpt-6.2-sol' },
      prompt: '',
      draftPrompt: null
    })

    const cmd = startup.startupPlan?.launchCommand ?? ''
    expect(cmd).toContain("'-m' 'user-pinned-model'")
    expect(cmd.indexOf("'-m' 'user-pinned-model'")).toBeGreaterThan(
      cmd.indexOf("'-m' 'gpt-6.2-sol'")
    )
    expect(startup.startupPlan?.sessionOptions).toBeUndefined()
  })
})
