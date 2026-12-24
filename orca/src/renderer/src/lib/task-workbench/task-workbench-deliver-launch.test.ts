import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tab, TabGroup } from '../../../../shared/tab-types'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { workspaceSessionStateSchema } from '../../../../shared/workspace-session-schema'
import { buildHydratedTabState } from '@/store/slices/tabs-hydration'
import { buildPersistedUnifiedTabSessionData } from '@/lib/workspace-session-unified-tabs'
import { getAgentRowConversationName } from '../../../../shared/agent-row-conversation-name'
import {
  TASK_WORKBENCH_DELIVER_SESSION_LABEL,
  isTaskWorkbenchDeliverSessionName
} from '@/components/task-workbench/task-workbench-deliver-session'
import {
  buildTaskWorkbenchDeliverInstruction,
  findTaskWorkbenchDeliverTabId,
  launchTaskWorkbenchDeliver,
  resetTaskWorkbenchDeliverInFlight,
  revealTaskWorkbenchDeliverTab,
  settleTaskWorkbenchDeliverSettlement,
  type TaskWorkbenchDeliverInput
} from './task-workbench-deliver-launch'

const mocks = vi.hoisted(() => {
  type MockTab = { id: string; quickCommandLabel?: string | null }
  const updateSettings = vi.fn()
  const store: {
    settings: {
      defaultTuiAgent: string | null
      disabledTuiAgents: string[]
      deliveryModels?: Record<string, string>
    }
    updateSettings?: typeof updateSettings
    detectedAgentIds: string[]
    remoteDetectedAgentIds: Record<string, string[]>
    unifiedTabsByWorktree: Record<string, MockTab[]>
    tabsByWorktree: Record<string, MockTab[]>
  } = {
    settings: { defaultTuiAgent: null, disabledTuiAgents: [] },
    updateSettings,
    detectedAgentIds: [],
    remoteDetectedAgentIds: {},
    unifiedTabsByWorktree: {},
    tabsByWorktree: {}
  }
  return {
    store,
    updateSettings,
    activateAndRevealWorktree: vi.fn(),
    activateTabAndFocusPane: vi.fn(),
    getConnectionId: vi.fn(),
    launchAgentInNewTab: vi.fn(),
    toastWarning: vi.fn(),
    toastError: vi.fn()
  }
})

vi.mock('sonner', () => ({
  toast: { warning: mocks.toastWarning, error: mocks.toastError }
}))

vi.mock('@/lib/agent-catalog', () => ({ getAgentLabel: (agent: string) => agent }))

vi.mock('@/store', () => ({
  useAppStore: {
    getState: () => mocks.store
  }
}))

vi.mock('@/lib/connection-context', () => ({
  getConnectionId: mocks.getConnectionId
}))

vi.mock('@/lib/launch-agent-in-new-tab', () => ({
  launchAgentInNewTab: mocks.launchAgentInNewTab
}))

vi.mock('@/lib/worktree-activation', () => ({
  activateAndRevealWorktree: mocks.activateAndRevealWorktree
}))

vi.mock('@/lib/activate-tab-and-focus-pane', () => ({
  activateTabAndFocusPane: mocks.activateTabAndFocusPane
}))

const WORKTREE_ID = 'repo-1::/work/tree'

function deliverInput(
  overrides: Partial<TaskWorkbenchDeliverInput> = {}
): TaskWorkbenchDeliverInput {
  return {
    worktreeId: WORKTREE_ID,
    targetBranch: 'main',
    integrationMode: 'pr',
    mergePullRequest: true,
    closeIssue: true,
    issueNumber: 42,
    archiveAfter: false,
    source: 'task_page',
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetTaskWorkbenchDeliverInFlight()
  mocks.store.settings = { defaultTuiAgent: null, disabledTuiAgents: [] }
  mocks.updateSettings.mockClear()
  mocks.store.detectedAgentIds = []
  mocks.store.remoteDetectedAgentIds = {}
  mocks.store.unifiedTabsByWorktree = {}
  mocks.store.tabsByWorktree = {}
  mocks.getConnectionId.mockReturnValue(null)
  mocks.activateAndRevealWorktree.mockReturnValue(true)
  mocks.toastWarning.mockClear()
  mocks.toastError.mockClear()
  mocks.launchAgentInNewTab.mockReturnValue({
    surface: { kind: 'local-terminal', tabId: 'tab-new' }
  })
})

describe('buildTaskWorkbenchDeliverInstruction', () => {
  it('carries the three inputs and the archive-by-human rule when the tick is off', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      deliverInput({ integrationMode: 'local-merge', archiveAfter: false })
    )
    expect(text).toContain(`Workspace: ${WORKTREE_ID}`)
    expect(text).toContain('Target branch: main')
    expect(text).toContain('local-merge')
    expect(text).toContain('swarm/skills/worktree-delivery/SKILL.md')
    // Issue #519: no unconditional external review in Step 2 — the skill decides
    // when one is required (explicit request or HEAD drift).
    expect(text).not.toContain('independent review')
    expect(text).toContain('inspect the actual diff')
    expect(text).toContain('Never write the primary checkout')
    expect(text).toContain('stop and report that instead')
    expect(text).toContain('Do not archive, remove, stop terminals or delete anything')
    expect(text).toContain('A human clicks Archive as the last step')
    // `<self>` is this instruction's placeholder, not a CLI alias: the agent is
    // told to write out the full workspace id instead of the angle brackets.
    expect(text).toContain('use the workspace id printed above, prefixed with `id:`')
    expect(text).toContain('`id:<repoId>::<path>`')
    expect(text).toContain('never the angle brackets')
    // The tick is what adds the archive step (issue #49); without it the
    // instruction contains no archive command at all.
    expect(text).not.toContain('orca worktree archive')
    expect(text).not.toContain('asked for the archive')
  })

  // K3: the PR requirement is not the default mode's privilege. Every mode must
  // name it, because a direct push of the target branch satisfies "remote" but
  // is not the delivery contract (README §7.11.3 rule 7).
  it.each(['pr', 'local-merge', 'squash'] as const)(
    'requires a pull request against the target branch in %s mode',
    (integrationMode) => {
      const text = buildTaskWorkbenchDeliverInstruction(deliverInput({ integrationMode }))

      expect(text).toContain('Integrate only through a pull request against the target branch')
      expect(text).toContain('This is unconditional in every integration mode')
      expect(text).toContain('never push the target branch directly')
      // The mode is still named, and its own line points at the PR, so the agent
      // never reads the mode as "integrate some other way".
      expect(text).toContain(`Integration mode: ${integrationMode} (`)
      expect(text).toContain('the PR carries')
      // No mode may offer a non-PR integration path in its own description.
      expect(text).not.toContain('merge into the target branch on this machine')
      expect(text).not.toContain('squash the change into one commit on the target branch')
    }
  )

  it('adds the archive step after the report when archiveAfter is set, plus the workspace label', () => {
    const text = buildTaskWorkbenchDeliverInstruction({
      ...deliverInput({ archiveAfter: true, source: 'sidebar', integrationMode: 'squash' }),
      workspaceLabel: 'web-app · feature/add-login'
    })
    expect(text).toContain(`web-app · feature/add-login (${WORKTREE_ID})`)
    expect(text).toContain('squash')
    // Issue #49 A1: the tick becomes the agent's own last step, and it is
    // ordered after the report so the report is written (and readable) first.
    expect(text).toContain('orca worktree archive --worktree <self> --json')
    expect(text).toContain('orca worktree unarchive')
    const reportIndex = text.indexOf('Report finished / unfinished / not authorized')
    expect(reportIndex).toBeGreaterThan(-1)
    expect(text.indexOf('orca worktree archive')).toBeGreaterThan(reportIndex)
    // The archive replaces only the archive prohibition: the completed write and
    // the no-cleanup rule stay, and no human-archive sentence contradicts it.
    expect(text).toContain('mark this workspace completed')
    expect(text).toContain('Do not remove, stop terminals or delete anything')
    expect(text).not.toContain('Do not archive, remove, stop terminals')
    // Issue #49 A3: a failed archive is reported, never retried, and never turns
    // the delivery into a failure.
    expect(text).toContain('If the archive fails, say so in the report')
    expect(text).toContain('do not retry it')
    expect(text).toContain('do not treat the delivery as unfinished')
  })

  // §7.12 §5: four authorized stages and their stop conditions. A2/A3/A4 in the
  // plan's acceptance matrix are these three cases and the archive case above.
  it('A2: names the merge when it is authorized, and forbids it when it is not', () => {
    const merged = buildTaskWorkbenchDeliverInstruction(
      deliverInput({ mergePullRequest: true, integrationMode: 'squash' })
    )
    expect(merged).toContain('gh pr merge <number> --squash')
    expect(merged).toContain('verify that the pull request reports `merged`')
    expect(merged).toContain('stop here and report it')

    const notMerged = buildTaskWorkbenchDeliverInstruction(
      deliverInput({ mergePullRequest: false })
    )
    // The prohibition names the command it forbids; what must be absent is the
    // executable merge step, not the sentence saying not to run it.
    expect(notMerged).not.toContain('gh pr merge <number>')
    expect(notMerged).toContain('Do not merge the pull request: merging was not authorized')
    expect(notMerged).toContain('not authorized')
    // The authorized steps still follow: an unticked merge is not a stop for
    // the issue close or the completed write.
    expect(notMerged).toContain('then continue with the authorized steps below')
    expect(notMerged).toContain('gh issue close #42')
    expect(notMerged).toContain('mark this workspace completed')
    // The completion comment states only what was authorized: it must not claim
    // the merge that the operator explicitly did not authorize.
    expect(notMerged).not.toContain('merged as')
    expect(notMerged).toContain('delivered: PR #<number> (merge not authorized)')
  })

  it('A2: an unticked merge plus an unticked close still marks completed, without either claim', () => {
    const text = buildTaskWorkbenchDeliverInstruction(
      deliverInput({ mergePullRequest: false, closeIssue: false })
    )
    expect(text).toContain('Do not merge the pull request')
    expect(text).toContain('Do not close the issue #42')
    expect(text).toContain('mark this workspace completed')
    expect(text).toContain('delivered: PR #<number> (merge not authorized)')
    expect(text).not.toContain('merged as')
    expect(text).not.toContain('issue #42 closed')
  })

  it('A3: names gh issue close with the page number, and never guesses one', () => {
    const withNumber = buildTaskWorkbenchDeliverInstruction(
      deliverInput({ closeIssue: true, issueNumber: 412 })
    )
    expect(withNumber).toContain('gh issue close #412 --comment')
    expect(withNumber).toContain('Closes #412')

    const withoutNumber = buildTaskWorkbenchDeliverInstruction(
      deliverInput({ closeIssue: true, issueNumber: undefined })
    )
    expect(withoutNumber).not.toContain('gh issue close')
    expect(withoutNumber).toContain('this page carries no issue number')

    const notAuthorized = buildTaskWorkbenchDeliverInstruction(
      deliverInput({ closeIssue: false, issueNumber: 412 })
    )
    expect(notAuthorized).not.toContain('gh issue close')
    expect(notAuthorized).toContain('Do not close the issue #412')
    expect(notAuthorized).toContain('not authorized')
  })

  it('A4: includes the archive step only when the tick is set, in any combination of ticks', () => {
    for (const mergePullRequest of [true, false]) {
      for (const closeIssue of [true, false]) {
        for (const archiveAfter of [true, false]) {
          const text = buildTaskWorkbenchDeliverInstruction(
            deliverInput({ mergePullRequest, closeIssue, archiveAfter })
          )
          // The completed write is unconditional.
          expect(text).toContain('mark this workspace completed')
          if (archiveAfter) {
            const reportIndex = text.indexOf('Report finished / unfinished / not authorized')
            expect(reportIndex).toBeGreaterThan(-1)
            expect(text).toContain('orca worktree archive --worktree <self> --json')
            // Report first, archive second — never the other way round.
            expect(text.indexOf('orca worktree archive')).toBeGreaterThan(reportIndex)
            // Never a stop condition, never a delivery verdict.
            expect(text).toContain('do not treat the delivery as unfinished')
          } else {
            expect(text).not.toContain('orca worktree archive')
            expect(text).toContain('Do not archive, remove, stop terminals or delete anything')
            expect(text).toContain('A human clicks Archive as the last step')
          }
        }
      }
    }
  })

  it('A9: always ends on the existing worktree-set write, never a new mechanism', () => {
    const text = buildTaskWorkbenchDeliverInstruction(deliverInput())
    expect(text).toContain('orca worktree set --worktree <self> --workspace-status completed')
    // Archive writes `isArchived`, so the claim is scoped to the completion state.
    expect(text).toContain('This is the only place delivery writes the completion state')
    expect(text).toContain('Never use --force')
    expect(text).toContain('never change branch protection')
  })

  it('states attention facts without turning them into an instruction to act', () => {
    const text = buildTaskWorkbenchDeliverInstruction({
      ...deliverInput(),
      attention: ['2 uncommitted files', '1 unpushed commit']
    })
    expect(text).toContain('Facts from the workbench')
    expect(text).toContain('- 2 uncommitted files')
    expect(text).toContain('- 1 unpushed commit')
  })

  it('names the missing evidence archive root explicitly when none is supplied', () => {
    const text = buildTaskWorkbenchDeliverInstruction(deliverInput({ archiveAfter: false }))
    expect(text).not.toContain('Evidence archive root:')
    expect(text).toContain('no evidence archive root was supplied by this launch')
    expect(text).toContain('Do not guess a root from disk')
    expect(text).toContain('preserve it on its own second line')
    expect(text).toContain('report the missing evidence archive root / `delivery_archive.py` registration gap under Unfinished')
    // Preserves the no-archive-command invariant when archiveAfter is off.
    expect(text).not.toContain('orca worktree archive')
  })

  it('wires delivery_archive.py and two-line comment coexistence when archiveRoot is provided', () => {
    const text = buildTaskWorkbenchDeliverInstruction({
      ...deliverInput({ archiveAfter: true }),
      archiveRoot: '/srv/swarm/archives'
    })
    expect(text).toContain('Evidence archive root: /srv/swarm/archives')
    expect(text).toContain(
      'python3 -B swarm/delivery_archive.py create --root "/srv/swarm/archives" ...'
    )
    expect(text).toContain('own second line after the `delivered: ...` line')
    expect(text).toContain('never appended on the same line with `;`')
    expect(text).toContain('orca worktree show --worktree <self> --json')
  })
})

describe('launchTaskWorkbenchDeliver', () => {
  // Issue #244: the model override is generic — any agent whose session-option
  // catalog applies a launch-time model flag gets it, and the confirmation's
  // submitted value becomes that agent's persisted `deliveryModels` default.
  it.each([
    ['codebuddy', 'custom-local:deepseek-v4.1-flash'],
    ['codex', 'gpt-5.3-codex'],
    ['claude', 'claude-opus-4-6']
  ])('passes the submitted model to %s', (agent, model) => {
    mocks.store.detectedAgentIds = [agent]

    launchTaskWorkbenchDeliver(deliverInput({ model, modelAgent: agent as TuiAgent }))

    expect(mocks.launchAgentInNewTab.mock.calls[0][0].model).toBe(model)
    // A submitted value is the authoritative choice and becomes the default.
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      deliveryModels: { [agent]: model }
    })
  })

  it('applies the persisted per-agent default when the field was not offered', () => {
    mocks.store.detectedAgentIds = ['codex']
    mocks.store.settings.deliveryModels = { codex: '  gpt-5.3-codex  ' }

    launchTaskWorkbenchDeliver(deliverInput())

    expect(mocks.launchAgentInNewTab.mock.calls[0][0].model).toBe('gpt-5.3-codex')
    // Not offered, not submitted: the persisted default is not rewritten.
    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  it('a submitted blank clears the persisted default for that agent only', () => {
    mocks.store.detectedAgentIds = ['codebuddy']
    mocks.store.settings.deliveryModels = {
      codebuddy: 'custom-local:deepseek-v4.1-flash',
      codex: 'gpt-5.3-codex'
    }

    launchTaskWorkbenchDeliver(deliverInput({ model: '   ', modelAgent: 'codebuddy' }))

    expect(mocks.launchAgentInNewTab.mock.calls[0][0].model).toBeUndefined()
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      deliveryModels: { codex: 'gpt-5.3-codex' }
    })
  })

  it('ignores a submitted model for an agent whose catalog has no launch-time flag', () => {
    // `aider` has no session-option catalog at all, so the field is never
    // rendered; even a caller that passes one must not leak a --model arg.
    mocks.store.detectedAgentIds = ['aider']
    mocks.store.settings.deliveryModels = { aider: 'aider-model' }

    launchTaskWorkbenchDeliver(deliverInput({ model: 'aider-model', modelAgent: 'aider' }))

    expect(mocks.launchAgentInNewTab.mock.calls[0][0].model).toBeUndefined()
    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  it('does not persist the default when the launch is refused', () => {
    mocks.store.detectedAgentIds = ['claude']
    mocks.launchAgentInNewTab.mockReturnValue(null)

    const result = launchTaskWorkbenchDeliver(
      deliverInput({ model: 'claude-opus-4-6', modelAgent: 'claude' })
    )

    expect(result).toEqual({ ok: false, reason: 'no-agent' })
    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  it('drops a model submitted for a different agent than the one that launches (issue #244)', () => {
    // The field described claude while the popover was open; by submit the
    // launcher resolves codex. The claude id belongs to another namespace: it
    // must not be launched, and it must not be persisted as codex's default.
    mocks.store.detectedAgentIds = ['codex']
    mocks.store.settings.deliveryModels = { codex: 'gpt-5.3-codex' }

    launchTaskWorkbenchDeliver(
      deliverInput({ model: 'claude-opus-4-6', modelAgent: 'claude' })
    )

    expect(mocks.launchAgentInNewTab.mock.calls[0][0].model).toBe('gpt-5.3-codex')
    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  // Issue #250: the confirmation's pick is authoritative, but only while it is
  // still a detected-and-enabled agent on the executing host.
  it('launches the agent the confirmation picked', () => {
    mocks.store.detectedAgentIds = ['claude', 'codebuddy']

    const result = launchTaskWorkbenchDeliver(deliverInput({ agent: 'codebuddy' }))

    expect(result).toMatchObject({ ok: true })
    expect(mocks.launchAgentInNewTab.mock.calls[0][0].agent).toBe('codebuddy')
  })

  it('refuses a pick that is no longer detected, without launching another agent', () => {
    mocks.store.detectedAgentIds = ['codex']

    const result = launchTaskWorkbenchDeliver(deliverInput({ agent: 'codebuddy' }))

    expect(result).toEqual({ ok: false, reason: 'agent-unavailable' })
    expect(mocks.launchAgentInNewTab).not.toHaveBeenCalled()
  })

  it('refuses a pick the host disabled while the panel was open', () => {
    mocks.store.detectedAgentIds = ['claude', 'codex']
    mocks.store.settings.disabledTuiAgents = ['codex']

    const result = launchTaskWorkbenchDeliver(deliverInput({ agent: 'codex' }))

    expect(result).toEqual({ ok: false, reason: 'agent-unavailable' })
    expect(mocks.launchAgentInNewTab).not.toHaveBeenCalled()
  })

  it('launches exactly once for the target worktree and passes the frozen marker', () => {
    mocks.store.detectedAgentIds = ['claude']
    const result = launchTaskWorkbenchDeliver(deliverInput({ source: 'sidebar' }))

    // `settlement` carries how far the instruction's delivery got (issue #60); the launch
    // result itself still answers only "a session started".
    expect(result).toMatchObject({ ok: true, tabId: 'tab-new' })
    expect(mocks.activateAndRevealWorktree).toHaveBeenCalledWith(WORKTREE_ID)
    expect(mocks.launchAgentInNewTab).toHaveBeenCalledTimes(1)
    const args = mocks.launchAgentInNewTab.mock.calls[0][0]
    expect(args.agent).toBe('claude')
    expect(args.worktreeId).toBe(WORKTREE_ID)
    expect(args.quickCommandLabel).toBe(TASK_WORKBENCH_DELIVER_SESSION_LABEL)
    expect(args.promptDelivery).toBe('submit-after-ready')
    expect(args.launchSource).toBe('sidebar')
    // Why: the delivery entry is the only host that reports what the agent did with the
    // instruction, so it must be the one that hears the verdict (issue #60).
    expect(typeof args.onPromptSubmitVerdict).toBe('function')
    expect(args.prompt).toContain('Target branch: main')
    // No launch into any other workspace.
    for (const [call] of mocks.launchAgentInNewTab.mock.calls) {
      expect(call.worktreeId).toBe(WORKTREE_ID)
    }
  })

  it('hands the archive step to the agent exactly when the operator ticked it', () => {
    mocks.store.detectedAgentIds = ['claude']

    launchTaskWorkbenchDeliver(deliverInput({ archiveAfter: true }))
    const ticked = mocks.launchAgentInNewTab.mock.calls[0][0].prompt
    const reportIndex = ticked.indexOf('Report finished / unfinished / not authorized')
    expect(reportIndex).toBeGreaterThan(-1)
    expect(ticked.indexOf('orca worktree archive --worktree <self>')).toBeGreaterThan(reportIndex)

    // The un-ticked launch on the same worktree must carry no archive command.
    launchTaskWorkbenchDeliver(deliverInput({ archiveAfter: false }))
    const unticked = mocks.launchAgentInNewTab.mock.calls[1][0].prompt
    expect(mocks.launchAgentInNewTab).toHaveBeenCalledTimes(2)
    expect(unticked).not.toContain('orca worktree archive')
  })

  it('returns no-agent without launching when the resolver finds nothing', () => {
    const result = launchTaskWorkbenchDeliver(deliverInput())

    expect(result).toEqual({ ok: false, reason: 'no-agent' })
    expect(mocks.launchAgentInNewTab).not.toHaveBeenCalled()
    expect(mocks.activateAndRevealWorktree).not.toHaveBeenCalled()
  })

  it('does not launch when a marker tab already exists (zero calls)', () => {
    mocks.store.detectedAgentIds = ['claude']
    mocks.store.unifiedTabsByWorktree[WORKTREE_ID] = [
      { id: 'tab-existing', quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL }
    ]

    expect(launchTaskWorkbenchDeliver(deliverInput())).toEqual({
      ok: false,
      reason: 'already-delivering'
    })
    expect(launchTaskWorkbenchDeliver(deliverInput())).toEqual({
      ok: false,
      reason: 'already-delivering'
    })
    expect(mocks.launchAgentInNewTab).not.toHaveBeenCalled()
    expect(mocks.activateAndRevealWorktree).not.toHaveBeenCalled()
  })

  it('launches exactly once across two activations, because the first publish is synchronous', () => {
    mocks.store.detectedAgentIds = ['claude']
    // Stand-in for createTab: the real launch publishes the marker tab before
    // launchAgentInNewTab returns, which is what makes the second call see it.
    mocks.launchAgentInNewTab.mockImplementation(() => {
      mocks.store.unifiedTabsByWorktree[WORKTREE_ID] = [
        { id: 'tab-new', quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL }
      ]
      return { surface: { kind: 'local-terminal', tabId: 'tab-new' } }
    })

    const first = launchTaskWorkbenchDeliver(deliverInput())
    const second = launchTaskWorkbenchDeliver(deliverInput())

    expect(first).toMatchObject({ ok: true, tabId: 'tab-new' })
    expect(second).toEqual({ ok: false, reason: 'already-delivering' })
    expect(mocks.launchAgentInNewTab).toHaveBeenCalledTimes(1)
  })

  // §7.12 A5, host-published route: the marker lands asynchronously, so a second
  // click in that window must not start a second agent. Local/structured routes
  // publish synchronously and are covered by the marker test above.
  it('launches once for a host-published surface, until its marker can arrive', () => {
    mocks.store.detectedAgentIds = ['claude']
    mocks.launchAgentInNewTab.mockReturnValue({ surface: { kind: 'host-published' } })

    const first = launchTaskWorkbenchDeliver(deliverInput())
    const second = launchTaskWorkbenchDeliver(deliverInput())

    expect(first).toMatchObject({ ok: true, tabId: '' })
    expect(second).toEqual({ ok: false, reason: 'already-delivering' })
    expect(mocks.launchAgentInNewTab).toHaveBeenCalledTimes(1)
  })

  it('does not keep a local launch blocked once its marker tab exists', () => {
    mocks.store.detectedAgentIds = ['claude']
    mocks.launchAgentInNewTab.mockImplementation(() => {
      mocks.store.unifiedTabsByWorktree[WORKTREE_ID] = [
        { id: 'tab-new', quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL }
      ]
      return { surface: { kind: 'local-terminal', tabId: 'tab-new' } }
    })

    expect(launchTaskWorkbenchDeliver(deliverInput())).toMatchObject({
      ok: true,
      tabId: 'tab-new'
    })
    // The marker is what refuses the second launch, not a time window.
    expect(launchTaskWorkbenchDeliver(deliverInput())).toEqual({
      ok: false,
      reason: 'already-delivering'
    })
  })

  it('also finds a marker on a legacy terminal row', () => {
    mocks.store.tabsByWorktree[WORKTREE_ID] = [
      { id: 'tab-legacy', quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL }
    ]

    expect(findTaskWorkbenchDeliverTabId(WORKTREE_ID)).toBe('tab-legacy')
    expect(launchTaskWorkbenchDeliver(deliverInput())).toEqual({
      ok: false,
      reason: 'already-delivering'
    })
  })
})

// Issue #60: creating the tab, writing the instruction, and the agent turning it into a turn are
// three different facts. These cases pin what the delivery entry is allowed to say about each.
describe('delivery settlement (issue #60)', () => {
  const accepted = {
    delivered: true,
    failureNotified: false
  }

  function launchWithDelivery(args: {
    verdict?: 'submitted' | 'written' | 'unconfirmed' | 'not-written'
    delivery?: {
      delivered: boolean
      failureNotified: boolean
      failureReason?:
        | { reason: 'no-pty' }
        | { reason: 'paste-unbound' }
        | { reason: 'ready-timeout'; expectedProcess?: string }
        | {
            reason: 'process-mismatch'
            expectedProcess: string
            foregroundProcess: string
          }
      routeUnreported?: boolean
    }
    omitDeliveryResult?: boolean
  }): ReturnType<typeof launchTaskWorkbenchDeliver> {
    mocks.store.detectedAgentIds = ['claude']
    mocks.launchAgentInNewTab.mockImplementation((launchArgs: { onPromptSubmitVerdict?: (v: never) => void }) => {
      if (args.verdict) {
        launchArgs.onPromptSubmitVerdict?.(args.verdict as never)
      }
      return {
        surface: { kind: 'local-terminal', tabId: 'tab-new' },
        ...(args.omitDeliveryResult
          ? {}
          : { promptDeliveryResult: Promise.resolve(args.delivery ?? accepted) })
      }
    })
    return launchTaskWorkbenchDeliver(deliverInput())
  }

  async function settled(result: ReturnType<typeof launchTaskWorkbenchDeliver>) {
    if (!result.ok) {
      throw new Error('expected a launch')
    }
    return await result.settlement
  }

  it('claims a submission only when the agent published the turn the write started', async () => {
    const result = launchWithDelivery({ verdict: 'submitted' })

    await expect(settled(result)).resolves.toEqual({ state: 'submitted' })
    // No interface copy for a state the reader can see in the new session.
    expect(mocks.toastWarning).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('keeps "written" as the claim when status says nothing either way', async () => {
    await expect(settled(launchWithDelivery({ verdict: 'written' }))).resolves.toEqual({
      state: 'written'
    })
    expect(mocks.toastWarning).not.toHaveBeenCalled()
  })

  // The field shape of the issue: the instruction sat in the input box while a turn that had
  // already started kept running. The entry says so instead of treating the paste as delivery.
  it('warns with the existing copy when the turn could not be confirmed', async () => {
    const result = launchWithDelivery({ verdict: 'unconfirmed' })

    await expect(settled(result)).resolves.toEqual({
      state: 'unconfirmed',
      reason: { reason: 'observed-no-turn' }
    })
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1)
    const [message, options] = mocks.toastWarning.mock.calls[0] as [
      string,
      { action: { label: string } }
    ]
    expect(message).toContain('did not observe a new turn')
    expect(options.action.label).toBe('Copy prompt')
    // Recovery must not duplicate the launch or resubmit: one launch, one paste attempt.
    expect(mocks.launchAgentInNewTab).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('reports a failed paste once, and not again when the terminal notice already spoke', async () => {
    const first = launchWithDelivery({
      delivery: {
        delivered: false,
        failureNotified: false,
        failureReason: { reason: 'no-pty' }
      }
    })
    await expect(settled(first)).resolves.toEqual({
      state: 'not-delivered',
      reason: { reason: 'no-pty' },
      alreadyNotified: false
    })
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    expect((mocks.toastError.mock.calls[0] as [string])[0]).toContain(
      'No terminal became available'
    )
    expect((mocks.toastError.mock.calls[0] as [string])[0]).toContain('press Enter once')
    expect(
      (mocks.toastError.mock.calls[0] as [string, { action: { label: string } }])[1].action.label
    ).toBe('Copy prompt')
    // Manual recovery never launches another agent or retries Enter into the old session.
    expect(mocks.launchAgentInNewTab).toHaveBeenCalledTimes(1)

    mocks.launchAgentInNewTab.mockClear()
    mocks.toastError.mockClear()
    const second = launchWithDelivery({
      delivery: {
        delivered: false,
        failureNotified: true,
        failureReason: {
          reason: 'process-mismatch',
          expectedProcess: 'traecli',
          foregroundProcess: 'sh'
        }
      }
    })
    await expect(settled(second)).resolves.toEqual({
      state: 'not-delivered',
      reason: {
        reason: 'process-mismatch',
        expectedProcess: 'traecli',
        foregroundProcess: 'sh'
      },
      alreadyNotified: true
    })
    // F6: one sentence, one surface — the readiness toast already said it.
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  // Issue #88: the host created the agent session, but this client had no bound PTY to paste
  // into. "No terminal became available" is false there, and it sent the reader looking for a
  // launch failure instead of repairing an instruction that never left Orca.
  it('says the session started when only the paste endpoint was missing', async () => {
    const result = launchWithDelivery({
      delivery: {
        delivered: false,
        failureNotified: false,
        failureReason: { reason: 'paste-unbound' },
        routeUnreported: true
      }
    })

    await expect(settled(result)).resolves.toEqual({
      state: 'not-delivered',
      reason: { reason: 'route-unreported', cause: { reason: 'paste-unbound' } },
      alreadyNotified: false
    })
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    const [message, options] = mocks.toastError.mock.calls[0] as [
      string,
      { action: { label: string } }
    ]
    expect(message).not.toContain('No terminal became available')
    expect(message).toContain('started in a new session')
    expect(message).toContain('could not deliver the instruction')
    expect(message).toContain('press Enter once')
    expect(options.action.label).toBe('Copy prompt')
    // Recovery stays manual: one launch, one paste attempt, no second agent.
    expect(mocks.launchAgentInNewTab).toHaveBeenCalledTimes(1)
  })

  it('treats a route that reports nothing as unreported rather than as a failure', async () => {
    await expect(settled(launchWithDelivery({ omitDeliveryResult: true }))).resolves.toEqual({
      state: 'unreported',
      reason: { reason: 'route-unreported' }
    })
    expect(mocks.toastWarning).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    expect((mocks.toastError.mock.calls[0] as [string])[0]).toContain('did not report')
  })

  it('shows the deepest process mismatch from a silent paired-host fallback', async () => {
    const result = launchWithDelivery({
      delivery: {
        delivered: false,
        failureNotified: false,
        failureReason: {
          reason: 'process-mismatch',
          expectedProcess: 'claude',
          foregroundProcess: 'sh'
        },
        routeUnreported: true
      }
    })

    await expect(settled(result)).resolves.toEqual({
      state: 'not-delivered',
      reason: {
        reason: 'route-unreported',
        cause: {
          reason: 'process-mismatch',
          expectedProcess: 'claude',
          foregroundProcess: 'sh'
        }
      },
      alreadyNotified: false
    })
    const message = (mocks.toastError.mock.calls[0] as [string])[0]
    expect(message).toContain('expected claude')
    expect(message).toContain('found sh')
    expect(message).not.toContain('did not report')
  })

  it('never rejects, so a host that ignores the promise cannot raise an unhandled failure', async () => {
    const launched = launchWithDelivery({ verdict: 'written' })
    if (!launched.ok) {
      throw new Error('expected a launch')
    }
    await expect(launched.settlement).resolves.toBeDefined()
  })

  it('settles a rejected delivery promise as unreported', async () => {
    mocks.store.detectedAgentIds = ['claude']
    mocks.launchAgentInNewTab.mockReturnValue({
      surface: { kind: 'local-terminal', tabId: 'tab-new' },
      promptDeliveryResult: Promise.reject(new Error('boom'))
    })
    await expect(settled(launchTaskWorkbenchDeliver(deliverInput()))).resolves.toEqual({
      state: 'unreported',
      reason: { reason: 'route-unreported' }
    })
  })
})

describe('settleTaskWorkbenchDeliverSettlement', () => {
  const delivered = Promise.resolve({ delivered: true, failureNotified: false })

  it('maps a route without a delivery result to unreported', async () => {
    await expect(
      settleTaskWorkbenchDeliverSettlement({ readVerdict: () => 'submitted' })
    ).resolves.toEqual({ state: 'unreported', reason: { reason: 'route-unreported' } })
  })

  it('reads the verdict only for a written instruction', async () => {
    const readVerdict = vi.fn(() => 'submitted' as const)
    await settleTaskWorkbenchDeliverSettlement({
      promptDeliveryResult: Promise.resolve({ delivered: false, failureNotified: false }),
      readVerdict
    })
    expect(readVerdict).not.toHaveBeenCalled()
  })

  it('treats a written-then-lost write as the failed delivery case', async () => {
    await expect(
      settleTaskWorkbenchDeliverSettlement({
        promptDeliveryResult: Promise.resolve({
          delivered: false,
          failureNotified: true,
          failureReason: { reason: 'ready-timeout', expectedProcess: 'claude' }
        }),
        readVerdict: () => 'not-written'
      })
    ).resolves.toEqual({
      state: 'not-delivered',
      reason: { reason: 'ready-timeout', expectedProcess: 'claude' },
      alreadyNotified: true
    })
  })

  it('keeps a reported write when the route published no verdict', async () => {
    await expect(
      settleTaskWorkbenchDeliverSettlement({ promptDeliveryResult: delivered, readVerdict: () => null })
    ).resolves.toEqual({ state: 'written' })
  })
})

describe('revealTaskWorkbenchDeliverTab', () => {
  it('activates the workspace and the existing marker tab', () => {
    mocks.store.unifiedTabsByWorktree[WORKTREE_ID] = [
      { id: 'tab-existing', quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL }
    ]

    expect(revealTaskWorkbenchDeliverTab(WORKTREE_ID)).toBe(true)
    expect(mocks.activateAndRevealWorktree).toHaveBeenCalledWith(WORKTREE_ID)
    expect(mocks.activateTabAndFocusPane).toHaveBeenCalledWith('tab-existing', null)
  })

  it('does nothing when there is no marker tab', () => {
    expect(revealTaskWorkbenchDeliverTab(WORKTREE_ID)).toBe(false)
    expect(mocks.activateAndRevealWorktree).not.toHaveBeenCalled()
    expect(mocks.activateTabAndFocusPane).not.toHaveBeenCalled()
  })
})

describe('D2 evidence', () => {
  // (a) The label survives the persisted round trip: the tab the launcher writes
  // is serialized as-is, validates against the session schema, and hydration
  // restores it from the same row shape.
  it('(a) quickCommandLabel survives persist, schema parse and hydration', () => {
    const tab: Tab = {
      id: 'tab-deliver',
      entityId: 'tab-deliver',
      groupId: 'group-1',
      worktreeId: WORKTREE_ID,
      contentType: 'terminal',
      label: 'Terminal 1',
      quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL,
      customLabel: null,
      color: null,
      sortOrder: 0,
      createdAt: 1
    }
    const group: TabGroup = {
      id: 'group-1',
      worktreeId: WORKTREE_ID,
      activeTabId: tab.id,
      tabOrder: [tab.id]
    }
    const persisted = buildPersistedUnifiedTabSessionData({
      unifiedTabsByWorktree: { [WORKTREE_ID]: [tab] },
      groupsByWorktree: { [WORKTREE_ID]: [group] },
      layoutByWorktree: { [WORKTREE_ID]: { type: 'leaf', groupId: group.id } },
      activeGroupIdByWorktree: { [WORKTREE_ID]: group.id }
    })
    expect(persisted.unifiedTabs?.[WORKTREE_ID]?.[0]?.quickCommandLabel).toBe(
      TASK_WORKBENCH_DELIVER_SESSION_LABEL
    )

    const parsed = workspaceSessionStateSchema.parse({
      activeRepoId: 'repo-1',
      activeWorktreeId: WORKTREE_ID,
      activeTabId: tab.id,
      tabsByWorktree: {},
      terminalLayoutsByTabId: {},
      ...persisted
    })
    const hydrated = buildHydratedTabState(parsed, new Set([WORKTREE_ID]))
    const restored = hydrated.unifiedTabsByWorktree[WORKTREE_ID]?.[0]
    expect(restored?.quickCommandLabel).toBe(TASK_WORKBENCH_DELIVER_SESSION_LABEL)
    expect(isTaskWorkbenchDeliverSessionName(restored?.quickCommandLabel)).toBe(true)
  })

  // (b) The row name the workbench reads resolves the label — no new field. A
  // user rename wins first, which is D2's accepted reopen condition.
  it('(b) the row conversation name resolves the marker, and a rename outranks it', () => {
    const base = {
      // Why no cast: `null` is the honest absent value here, and the widened
      // `string | null` annotation the old assertion carried also widened
      // `aiVaultTitle` past its branded type. The rename case below supplies its
      // own `customTitle` and never mutates this object.
      customTitle: null,
      quickCommandLabel: TASK_WORKBENCH_DELIVER_SESSION_LABEL,
      aiVaultTitle: null,
      generatedTitle: null,
      title: 'Terminal 1',
      defaultTitle: 'Terminal 1'
    }
    expect(getAgentRowConversationName(base, 'claude', true)).toBe(
      TASK_WORKBENCH_DELIVER_SESSION_LABEL
    )
    expect(getAgentRowConversationName({ ...base, customTitle: 'my rename' }, 'claude', true)).toBe(
      'my rename'
    )
  })
})
