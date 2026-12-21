import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '@/store'
import { lazyWithRetry } from '@/lib/lazy-with-retry'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import NewWorkspaceComposerCard from '@/components/NewWorkspaceComposerCard'
import AgentSettingsDialog from '@/components/agent/AgentSettingsDialog'
import type { AddRepoDialogHostedController } from '@/components/sidebar/use-add-repo-hosted-controller'
import { useComposerState } from '@/hooks/useComposerState'
import type { QuickComposerModelOverride } from '@/hooks/composer-state/quick-startup-plan'
import {
  isTaskSourceWorkItemSelectionKind,
  pickQuickWorkspaceAgent,
  resolveQuickWorkspaceAgentSelection
} from '@/lib/quick-workspace-agent-selection'
import type { LinkedWorkItemSummary } from '@/lib/new-workspace'
import { shouldAllowComposerEnterSubmitTarget } from '@/lib/new-workspace-enter-guard'
import { isScreenSubmitShortcut } from '@/lib/screen-submit-shortcut'
import type { GitHubWorkItem } from '../../../shared/github/work-item-types'
import type { TuiAgent } from '../../../shared/tui-agent'
import type { WorkspaceSource as WorkspaceCreateTelemetrySource } from '../../../shared/workspace-source'
import type { WorkspaceStatus } from '../../../shared/worktree/types'
import type { TaskSourceContext } from '../../../shared/task-source-context'
import { translate } from '@/i18n/i18n'
import { getWorkspaceComposerInitialFocusTarget } from '@/lib/workspace-composer-initial-focus'
import { getFolderWorkspacePrimaryActionLabel } from '@/components/sidebar/folder-workspace-composer-helpers'
import {
  DEFAULT_SWARM_MAX_WORKERS,
  launchModeBlocksCreate,
  parseSwarmMaxWorkers,
  type MentoredLaunchLayout,
  type NewWorkspaceLaunchMode
} from '@/lib/swarm-launch-prompt'
import { resolveSwarmLaunchAuthorizationTerms } from '../../../shared/swarm-launch-terms'
import { usePeerCompose } from '@/hooks/use-peer-compose'
import { peerGatePrimaryDisabled } from '@/lib/peer-compose-gate'

// Why: match App-level AddRepoDialog loading — the add flow is off the hot
// path for the composer, so keep its clone/SSH machinery out of the entry render.
const HostedAddRepoDialog = lazyWithRetry(() => import('@/components/sidebar/AddRepoDialog'), {
  reloadKey: 'composer-add-repo'
})

type ComposerModalData = {
  prefilledName?: string
  initialRepoId?: string
  initialEphemeralVmRecipeId?: string
  initialProjectGroupId?: string
  linkedWorkItem?: LinkedWorkItemSummary | null
  initialGitHubWorkItem?: GitHubWorkItem | null
  taskSourceContext?: TaskSourceContext | null
  initialBaseBranch?: string
  initialWorkspaceStatus?: WorkspaceStatus
  enableIssueAutomation?: boolean
  /** Telemetry surface that opened the composer. Set by each
   *  `openModal('new-workspace-composer', ...)` site so
   *  `workspace_created.source` carries the right value. Falls back to
   *  `unknown` when omitted. */
  telemetrySource?: WorkspaceCreateTelemetrySource
  contextualTourSource?: string
  setupGuideTourRequestId?: string
  /** Why: Settings opens the composer on a specific task-level path (an imported Peer draft). */
  initialLaunchMode?: NewWorkspaceLaunchMode
}

export default function NewWorkspaceComposerModal(): React.JSX.Element | null {
  const visible = useAppStore((s) => s.activeModal === 'new-workspace-composer')
  const modalData = useAppStore((s) => s.modalData as ComposerModalData | undefined)
  const closeModal = useAppStore((s) => s.closeModal)

  if (!visible) {
    return null
  }

  return <ComposerModalBody modalData={modalData ?? {}} onClose={closeModal} />
}

function ComposerModalBody({
  modalData,
  onClose
}: {
  modalData: ComposerModalData
  onClose: () => void
}): React.JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null)
  const submitCancelledRef = useRef(false)
  const handleDismiss = useCallback(() => {
    submitCancelledRef.current = true
    onClose()
  }, [onClose])
  const isSubmissionCancelled = useCallback(() => submitCancelledRef.current, [])

  return (
    <Dialog open onOpenChange={(open) => !open && handleDismiss()}>
      <DialogContent
        ref={dialogRef}
        className="flex max-h-[calc(100vh-2rem)] flex-col overflow-hidden sm:max-w-lg"
        onEscapeKeyDown={(event) => {
          if (dialogRef.current?.querySelector('[data-sparse-preset-editor]')) {
            event.preventDefault()
          }
        }}
        onOpenAutoFocus={(event) => {
          // Why: Radix's FocusScope fires this once the dialog has mounted.
          // preventDefault stops it from focusing whatever first-tabbable it
          // picks (close button), and we instead focus the name/source field
          // so users can start typing immediately.
          event.preventDefault()
          const content = event.currentTarget as HTMLElement
          getWorkspaceComposerInitialFocusTarget(content)?.focus({ preventScroll: true })
        }}
      >
        <QuickTabBody
          modalData={modalData}
          onClose={onClose}
          isSubmissionCancelled={isSubmissionCancelled}
          active
        />
      </DialogContent>
    </Dialog>
  )
}

function QuickTabBody({
  modalData,
  onClose,
  isSubmissionCancelled,
  active
}: {
  modalData: ComposerModalData
  onClose: () => void
  isSubmissionCancelled: () => boolean
  active: boolean
}): React.JSX.Element {
  const settings = useAppStore((s) => s.settings)
  const {
    cardProps,
    composerRef,
    onComposerNodeChange,
    nameInputRef,
    submitQuick,
    createDisabled: composerCreateDisabled,
    selectAddedProjectRepo
  } = useComposerState({
    initialName: modalData.prefilledName ?? '',
    // Why: the modal is quick-create only now, so prompt-prefill state is
    // intentionally ignored even if older callers still send it.
    initialPrompt: '',
    initialLinkedWorkItem: modalData.linkedWorkItem ?? null,
    initialGitHubWorkItem: modalData.initialGitHubWorkItem ?? null,
    initialTaskSourceContext: modalData.taskSourceContext ?? null,
    initialRepoId: modalData.initialRepoId,
    initialEphemeralVmRecipeId: modalData.initialEphemeralVmRecipeId,
    initialProjectGroupId: modalData.initialProjectGroupId,
    initialWorkspaceStatus: modalData.initialWorkspaceStatus,
    ...(modalData.initialBaseBranch ? { initialBaseBranch: modalData.initialBaseBranch } : {}),
    persistDraft: false,
    onCreated: onClose,
    isSubmissionCancelled,
    ...(modalData.telemetrySource ? { telemetrySource: modalData.telemetrySource } : {}),
    enableIssueAutomation: modalData.enableIssueAutomation === true,
    createGateMode: 'quick'
  })
  // Why: the composer's built-in `onOpenAgentSettings` handler navigates to
  // the settings page and closes the modal. For the quick-create flow we want
  // a less disruptive affordance — a nested dialog layered over the composer
  // so the user can tweak agents without losing their in-progress workspace
  // name/repo selection.
  const [agentSettingsOpen, setAgentSettingsOpen] = useState(false)
  // Why: once the user picks an agent, their choice wins and must not be
  // overwritten when the derived "preferred" value changes (e.g. detection
  // finishes and adds more installed agents to the set). Track that with an
  // override rather than an effect that mirrors a prop into state — deriving
  // during render keeps the selection in sync with the detected set without
  // triggering an extra commit.
  const [quickAgentOverride, setQuickAgentOverride] = useState<TuiAgent | null | undefined>(
    undefined
  )
  const [recommendedModelOverride, setRecommendedModelOverride] =
    useState<QuickComposerModelOverride | null>(null)
  const hasTaskSourceWorkItem = useMemo<boolean>(
    () => isTaskSourceWorkItemSelectionKind(cardProps.smartNameSelection?.kind),
    [cardProps.smartNameSelection]
  )
  const preferredQuickAgent = useMemo<TuiAgent | null>(() => {
    const pref = settings?.defaultTuiAgent
    // Why: detection can still be pending when quick-create submits; keep the
    // prior catalog fallback while filtering disabled agents out of that choice.
    return pickQuickWorkspaceAgent(pref, cardProps.detectedAgentIds, settings?.disabledTuiAgents, {
      // Why: the Start-from work item (issue/PR/MR) is the single source of this
      // flag for every entry point — the in-modal picker and any caller that
      // seeds `linkedWorkItem` both surface as `smartNameSelection` here, so a
      // P1b issue-tab "Create workspace" reuses this default instead of adding
      // a second implementation.
      taskSourceWorkItem: hasTaskSourceWorkItem
    })
  }, [
    cardProps.detectedAgentIds,
    hasTaskSourceWorkItem,
    settings?.defaultTuiAgent,
    settings?.disabledTuiAgents
  ])
  const resolvedQuickAgentSelection = resolveQuickWorkspaceAgentSelection({
    quickAgentOverride,
    preferredQuickAgent,
    detectedAgentIds: cardProps.detectedAgentIds,
    disabledTuiAgents: settings?.disabledTuiAgents
  })
  if (resolvedQuickAgentSelection.quickAgentOverride !== quickAgentOverride) {
    // Why: detection/settings changes can invalidate a user-picked agent; repair
    // before the child selector renders an unavailable option for one commit.
    setQuickAgentOverride(resolvedQuickAgentSelection.quickAgentOverride)
    setRecommendedModelOverride(null)
  }
  const quickAgent = resolvedQuickAgentSelection.quickAgent

  const handleQuickAgentChange = useCallback((agent: TuiAgent | null) => {
    setQuickAgentOverride(agent)
    setRecommendedModelOverride(null)
  }, [])

  const handleRecommendedQuickAgentSelect = useCallback((agent: TuiAgent, profile: string) => {
    setQuickAgentOverride(agent)
    const trimmed = profile.trim()
    setRecommendedModelOverride(
      trimmed.length > 0 && trimmed !== 'default' ? { agent, model: trimmed } : null
    )
  }, [])

  // Why: a project-group (folder) target creates a folder workspace and never launches an agent
  // itself, so the start mode does not apply to it — no control, no label, no gate.
  const isFolderWorkspaceTarget =
    cardProps.projectOptions.find((option) => option.id === cardProps.selectedProjectId)?.kind ===
    'project-group'

  // Why local state, not a setting: the start mode belongs to this one workspace,
  // and a stale global "always swarm" would silently change every later create.
  const [launchMode, setLaunchMode] = useState<NewWorkspaceLaunchMode>(
    modalData.initialLaunchMode ?? 'single'
  )
  const [maxWorkers, setMaxWorkers] = useState<string>(String(DEFAULT_SWARM_MAX_WORKERS))
  // Why local state like launchMode: the pair belongs to this one workspace, and a
  // remembered Mentor would silently change every later create.
  const [mentorAgent, setMentorAgent] = useState<TuiAgent | null>(null)
  const [mentorLayout, setMentorLayout] = useState<MentoredLaunchLayout>('split')
  const [mentorModelOverride, setMentorModelOverride] = useState<QuickComposerModelOverride | null>(
    null
  )
  const parsedMaxWorkers = parseSwarmMaxWorkers(maxWorkers)
  const launchModeForCreate: NewWorkspaceLaunchMode = isFolderWorkspaceTarget
    ? 'single'
    : launchMode
  const peerLaunch = usePeerCompose({
    active,
    mode: launchModeForCreate,
    onLaunched: onClose
  })
  // Why the peer gate replaces (not adds to) the workspace gates: a Peer trial creates no Orca
  // worktree, so a missing workspace name or project says nothing about whether it can launch.
  const createDisabled =
    launchModeForCreate === 'peer'
      ? // The gate is one rule in `peerGatePrimaryDisabled`: no review yet means "ask for one", a
        // review means the confirm panel owns the action, and blockers/busy states stay disabled.
        peerGatePrimaryDisabled(peerLaunch)
      : composerCreateDisabled ||
        launchModeBlocksCreate(
          launchModeForCreate,
          maxWorkers,
          quickAgent !== null,
          mentorAgent !== null
        )
  // Why the same resolver the launch uses: the confirm surface must show what will be sent, not
  // a re-rendering of the settings, so it cannot drift from the brief.
  const launchTermsSummary = resolveSwarmLaunchAuthorizationTerms(settings)

  const handleCreate = useCallback(async (): Promise<void> => {
    if (launchModeForCreate === 'peer') {
      // Why two steps: a Peer launch starts processes on the execution host, so the confirm surface
      // shows the resolved trial and the authorization it carries before the adapter is called.
      if (peerLaunch.review !== null) {
        return
      }
      void peerLaunch.beginConfirm()
      return
    }
    const effectiveMentorModel =
      mentorModelOverride?.agent === mentorAgent ? mentorModelOverride.model : null
    await submitQuick(
      quickAgent,
      {
        mode: launchModeForCreate,
        maxWorkers: parsedMaxWorkers,
        ...(launchModeForCreate === 'mentored' && mentorAgent !== null
          ? {
              mentored: {
                mentorAgent,
                layout: mentorLayout,
                mentorModel: effectiveMentorModel
              }
            }
          : {})
      },
      recommendedModelOverride
    )
  }, [
    launchModeForCreate,
    parsedMaxWorkers,
    peerLaunch,
    quickAgent,
    mentorAgent,
    mentorLayout,
    mentorModelOverride,
    recommendedModelOverride,
    submitQuick
  ])
  // Why: Add Project layers over the composer as a nested dialog instead of
  // replacing it in the activeModal slot — closing the composer mid-flow (and
  // losing the typed name/prompt) was the old, abrupt behavior. Once opened it
  // stays mounted so cancel/complete plays the close animation and the
  // dialog's close effects can abort in-flight clone/scan work. (Folder/non-git
  // outcomes still navigate away and tear the whole modal down.)
  const [addProjectOpen, setAddProjectOpen] = useState(false)
  const [addProjectMounted, setAddProjectMounted] = useState(false)
  const [setLocationOpen, setSetLocationOpen] = useState(false)
  const handleOpenAddProject = useCallback((): void => {
    setAddProjectMounted(true)
    setAddProjectOpen(true)
  }, [])
  const handleProjectAdded = useCallback(
    (repoId: string): void => {
      selectAddedProjectRepo(repoId)
    },
    [selectAddedProjectRepo]
  )
  const handleAddProjectCloseAutoFocus = useCallback(
    (event: Event): void => {
      // Why: after adding a project the next step is naming the worktree.
      // Radix would try to restore focus to the (unmounted) combobox row that
      // opened the dialog; send it to the name field instead — the same place
      // picking a project from the combobox lands.
      event.preventDefault()
      nameInputRef?.current?.focus()
    },
    [nameInputRef]
  )
  const addProjectController = useMemo<AddRepoDialogHostedController>(
    () => ({
      open: addProjectOpen,
      onOpenChange: setAddProjectOpen,
      onProjectAdded: handleProjectAdded,
      onCloseAutoFocus: handleAddProjectCloseAutoFocus
    }),
    [addProjectOpen, handleAddProjectCloseAutoFocus, handleProjectAdded]
  )
  const primaryActionLabel = isFolderWorkspaceTarget
    ? getFolderWorkspacePrimaryActionLabel()
    : launchModeForCreate === 'peer'
      ? translate('auto.components.NewWorkspaceComposerModal.reviewPeerTrial', 'Review Peer trial')
      : launchModeForCreate === 'swarm'
        ? translate(
            'auto.components.NewWorkspaceComposerModal.createAndStartCoordinator',
            'Create workspace & start coordinator'
          )
        : cardProps.selectedRepoIsGit
          ? translate('auto.components.NewWorkspaceComposerModal.createWorktree', 'Create worktree')
          : translate(
              'auto.components.NewWorkspaceComposerModal.createWorkspace',
              'Create workspace'
            )

  // Cmd/Ctrl+Enter submits. Escape belongs to the dialog's dismissable layer:
  // the page-style "blur the focused field first" rule assumes the user chose
  // that field, but this dialog auto-focuses the name input on open, so handling
  // Escape here swallowed every first press and left the composer stuck open.
  // Radix also closes only the topmost layer, so nested popovers/selects/dialogs
  // keep their own Escape without needing a guard here.
  const nestedDialogOpen = agentSettingsOpen || addProjectOpen || setLocationOpen
  useEffect(() => {
    if (!active || nestedDialogOpen) {
      // Why: while a nested dialog (Add Project / Agents / Set location) is layered
      // on top, this capture-phase handler must not fire composer submit underneath it.
      return
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      // Why: workspace creation is screen-local submit behavior, not a
      // user-configurable app command.
      if (!isScreenSubmitShortcut(event)) {
        return
      }
      const target = event.target
      if (!(target instanceof HTMLElement)) {
        return
      }
      if (!shouldAllowComposerEnterSubmitTarget(target, composerRef.current)) {
        return
      }
      if (createDisabled || composerRef.current?.hasAttribute('data-sparse-preset-editing')) {
        return
      }
      event.preventDefault()
      void handleCreate()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [active, composerRef, createDisabled, handleCreate, nestedDialogOpen])

  return (
    <>
      <DialogHeader className="gap-1">
        <DialogTitle className="text-base font-semibold">
          {isFolderWorkspaceTarget
            ? translate(
                'auto.components.sidebar.FolderWorkspaceComposerDialog.title',
                'Create Folder Workspace'
              )
            : primaryActionLabel}
        </DialogTitle>
        <DialogDescription className="sr-only">
          {translate(
            'auto.components.NewWorkspaceComposerModal.fa90f739a5',
            'Choose the project, workspace name, and agent before creating the workspace.'
          )}
        </DialogDescription>
      </DialogHeader>
      <NewWorkspaceComposerCard
        contextualTourSource={modalData.contextualTourSource}
        // Keep focus rings and the Advanced hover highlight inside the scroll padding.
        containerClassName="px-2"
        contentClassName="-mx-2 flex-1 overflow-y-auto px-2 pb-1 scrollbar-sleek"
        composerRef={composerRef}
        onComposerNodeChange={onComposerNodeChange}
        nameInputRef={nameInputRef}
        quickAgent={quickAgent}
        onQuickAgentChange={handleQuickAgentChange}
        onRecommendedQuickAgentSelect={handleRecommendedQuickAgentSelect}
        {...cardProps}
        primaryActionLabel={primaryActionLabel}
        launchMode={launchModeForCreate}
        onLaunchModeChange={isFolderWorkspaceTarget ? undefined : setLaunchMode}
        maxWorkers={maxWorkers}
        onMaxWorkersChange={setMaxWorkers}
        launchTermsSummary={launchTermsSummary}
        peerLaunch={peerLaunch}
        mentorAgent={mentorAgent}
        onMentorAgentChange={(agent) => {
          setMentorAgent(agent)
          setMentorModelOverride(null)
        }}
        onRecommendedMentorAgentSelect={(agent, profile) => {
          setMentorAgent(agent)
          const trimmed = profile.trim()
          setMentorModelOverride(
            trimmed.length > 0 && trimmed !== 'default' ? { agent, model: trimmed } : null
          )
        }}
        mentorLayout={mentorLayout}
        onMentorLayoutChange={setMentorLayout}
        createDisabled={createDisabled}
        onOpenAgentSettings={() => setAgentSettingsOpen(true)}
        onCreate={() => void handleCreate()}
        onAddProjectOverride={handleOpenAddProject}
        onNestedDialogOpenChange={setSetLocationOpen}
      />
      <AgentSettingsDialog open={agentSettingsOpen} onOpenChange={setAgentSettingsOpen} />
      {addProjectMounted ? (
        <Suspense fallback={null}>
          <HostedAddRepoDialog hosted={addProjectController} />
        </Suspense>
      ) : null}
    </>
  )
}
