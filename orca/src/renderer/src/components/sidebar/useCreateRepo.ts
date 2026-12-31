// Create-project flow hook for AddRepoDialog (orca#763), split from
// AddRepoCreateStep so the create-state machine stays scoped and testable.
import { useCallback, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useAppStore } from '@/store'
import { useMountedRef } from '@/hooks/useMountedRef'
import { activateAndRevealWorktree } from '@/lib/worktree-activation'
import { markOnboardingProjectAdded } from '@/lib/onboarding-project-checklist'
import { callRuntimeRpc, getActiveRuntimeTarget } from '@/runtime/runtime-rpc-client'
import { isGitRepoKind } from '../../../../shared/repo-kind'
import type { Repo } from '../../../../shared/repo-types'
import type { GiteaCreatedRepo } from '../../../../shared/gitea-types'
import { translate } from '@/i18n/i18n'
import { extractIpcErrorMessage } from '@/lib/ipc-error'
import { upsertAddedRepoWithProjectHostSetup } from './add-repo-store-upsert'
import { worktreeRefreshOptions } from './add-repo-runtime-owner'
import type { ExecutionHostId } from '../../../../shared/execution-host'

export function useCreateRepo(
  fetchWorktrees: (
    repoId: string,
    options?: { requireAuthoritative?: boolean; executionHostId?: ExecutionHostId }
  ) => Promise<boolean>,
  closeModal: () => void,
  onGitRepoReady?: (repoId: string, executionHostId?: ExecutionHostId) => void | Promise<void>,
  options: {
    hostId?: string | null
    runtimeEnvironmentId?: string | null
    sshTargetId?: string | null
  } = {}
) {
  const [createName, setCreateName] = useState('')
  const [createParent, setCreateParent] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  // Why: the forge target is local-only (it clones into a local parent). Remote
  // hosts keep using createRemote/create on their own path.
  const [createTarget, setCreateTarget] = useState<'local' | 'forge'>('local')
  const [createOwner, setCreateOwner] = useState('')
  const [createPrivate, setCreatePrivate] = useState(false)
  const [createAutoInit, setCreateAutoInit] = useState(true)
  const [createScaffold, setCreateScaffold] = useState(true)
  // Why: when the server-side create succeeds but the clone fails, keep the
  // created repo so the dialog can name it and the URL for a manual retry.
  const [forgeCreatedRepo, setForgeCreatedRepo] = useState<GiteaCreatedRepo | null>(null)
  const mountedRef = useMountedRef()
  const hostToken = options.hostId ?? options.sshTargetId ?? ''
  const hostTokenRef = useRef(hostToken)
  hostTokenRef.current = hostToken

  // Why: monotonic ID so stale create callbacks can detect they were superseded
  // when the user clicks Back or closes the dialog mid-create. Mirrors the
  // cloneGenRef pattern in AddRepoDialog.
  const createGenRef = useRef(0)

  const resetCreateState = useCallback(() => {
    createGenRef.current++
    setCreateName('')
    setCreateParent('')
    setCreateError(null)
    setIsCreating(false)
    // Why: a host change must drop a forge target so a remote host can never
    // route into the local-only repos:clone path.
    setCreateTarget('local')
    setCreateOwner('')
    setCreatePrivate(false)
    setCreateAutoInit(true)
    setCreateScaffold(true)
    setForgeCreatedRepo(null)
  }, [])

  const handlePickParent = useCallback(async (): Promise<string | null> => {
    if (options.sshTargetId) {
      // Why: the native picker can only browse the client machine. SSH create
      // uses a host path typed by the user until remote folder picking exists.
      toast.error(
        translate(
          'auto.components.sidebar.AddRepoCreateStep.ssh_parent_manual',
          'Enter an SSH parent path.'
        )
      )
      return null
    }
    if (options.runtimeEnvironmentId?.trim()) {
      // Why: the native folder picker returns a client-local path. Runtime
      // project creation needs an explicit host parent path.
      toast.error(
        translate(
          'auto.components.sidebar.AddRepoCreateStep.875dda0995',
          'Enter a host parent path.'
        )
      )
      return null
    }
    const gen = createGenRef.current
    const dir = await window.api.repos.pickDirectory()
    if (dir && gen === createGenRef.current && mountedRef.current) {
      setCreateParent(dir)
      setCreateError(null)
      return dir
    }
    return null
  }, [mountedRef, options.runtimeEnvironmentId, options.sshTargetId])

  const handleCreate = useCallback(async () => {
    const name = createName.trim()
    const parentPath = createParent.trim()
    if (!name || !parentPath) {
      return
    }
    const requestHostToken = hostTokenRef.current
    const gen = ++createGenRef.current
    setIsCreating(true)
    setCreateError(null)
    try {
      // Why: forge create is local-only — it creates the server repo, then reuses
      // the ordinary local clone + registration path. Remote hosts never enter here.
      if (createTarget === 'forge' && !options.sshTargetId && !options.runtimeEnvironmentId) {
        const created = await window.api.repos.createOnForge({
          name,
          owner: createOwner.trim() || null,
          private: createPrivate,
          autoInit: createAutoInit
        })
        if (
          gen !== createGenRef.current ||
          requestHostToken !== hostTokenRef.current ||
          !mountedRef.current
        ) {
          return
        }
        if (!created.ok) {
          setCreateError(created.error)
          return
        }
        let cloned: Repo
        try {
          cloned = await window.api.repos.clone({
            url: created.repo.cloneUrl,
            destination: parentPath,
            scaffold: createScaffold
          })
        } catch (cloneErr) {
          if (
            gen !== createGenRef.current ||
            requestHostToken !== hostTokenRef.current ||
            !mountedRef.current
          ) {
            return
          }
          const message = created.repo.owner
            ? `${created.repo.owner}/${created.repo.name}`
            : created.repo.name
          setForgeCreatedRepo(created.repo)
          setCreateError(
            `Created ${message} on the forge, but cloning it failed: ${extractIpcErrorMessage(
              cloneErr,
              String(cloneErr)
            )}. Clone ${created.repo.htmlUrl} to continue.`
          )
          return
        }
        if (
          gen !== createGenRef.current ||
          requestHostToken !== hostTokenRef.current ||
          !mountedRef.current
        ) {
          return
        }
        const { repo } = upsertAddedRepoWithProjectHostSetup(cloned, {
          runtimeEnvironmentId: options.runtimeEnvironmentId,
          sshConnectionId: options.sshTargetId
        })
        toast.success(
          translate('auto.components.sidebar.AddRepoCreateStep.5e97f0c4b9', 'Project created'),
          { description: repo.displayName }
        )
        await fetchWorktrees(repo.id)
        if (
          gen !== createGenRef.current ||
          requestHostToken !== hostTokenRef.current ||
          !mountedRef.current
        ) {
          return
        }
        await onGitRepoReady?.(repo.id)
        return
      }

      const target = options.runtimeEnvironmentId?.trim()
        ? { kind: 'environment' as const, environmentId: options.runtimeEnvironmentId.trim() }
        : getActiveRuntimeTarget({
            ...useAppStore.getState().settings,
            activeRuntimeEnvironmentId: null
          })
      // Why: Create Project is intentionally Git-only; non-Git folders use the
      // existing add-folder flows instead of this path.
      const createKind = 'git' as const
      const result = options.sshTargetId
        ? await window.api.repos.createRemote({
            connectionId: options.sshTargetId,
            parentPath,
            name,
            kind: createKind
          })
        : target.kind === 'environment'
          ? await callRuntimeRpc<{ repo: Repo } | { error: string }>(
              target,
              'repo.create',
              {
                parentPath,
                name,
                kind: createKind,
                scaffold: createScaffold
              },
              { timeoutMs: 60_000 }
            )
          : await window.api.repos.create({
              parentPath,
              name,
              kind: createKind,
              scaffold: createScaffold
            })
      // Why: if the user closed the dialog or clicked Back mid-create,
      // createGenRef was bumped by resetCreateState. Ignore stale results.
      if (
        gen !== createGenRef.current ||
        requestHostToken !== hostTokenRef.current ||
        !mountedRef.current
      ) {
        return
      }
      if ('error' in result) {
        setCreateError(result.error)
        return
      }
      const { alreadyPresent: wasDeduped, repo } = upsertAddedRepoWithProjectHostSetup(
        result.repo,
        {
          runtimeEnvironmentId: options.runtimeEnvironmentId,
          sshConnectionId: options.sshTargetId
        }
      )
      // Why: the IPC handler dedupes by path (see repos:create) and returns
      // the existing repo unchanged. If its host identity is already in our store, the
      // handler took the dedup path — no new project was created, so don't
      // claim one was.
      if (wasDeduped) {
        toast.info(
          translate(
            'auto.components.sidebar.AddRepoCreateStep.2c12db1511',
            'Project already added'
          ),
          {
            description: repo.displayName
          }
        )
      } else {
        toast.success(
          translate('auto.components.sidebar.AddRepoCreateStep.5e97f0c4b9', 'Project created'),
          {
            description: repo.displayName
          }
        )
      }
      if (isGitRepoKind(repo)) {
        // Why: Git repos use the shared default-checkout completion path.
        // Why: if refresh is temporarily non-authoritative, the shared opener
        // still reveals the project so the user is not left in a completed add flow.
        const ownerOptions = worktreeRefreshOptions(
          options.runtimeEnvironmentId,
          options.sshTargetId
        )
        await fetchWorktrees(repo.id, ownerOptions)
        if (
          gen !== createGenRef.current ||
          requestHostToken !== hostTokenRef.current ||
          !mountedRef.current
        ) {
          return
        }
        await (ownerOptions.executionHostId
          ? onGitRepoReady?.(repo.id, ownerOptions.executionHostId)
          : onGitRepoReady?.(repo.id))
      } else {
        // Why: folder repos skip the Git default-checkout handoff, so activate the synthetic
        // root workspace before closing. Matches addNonGitFolder's behavior.
        const ownerOptions = worktreeRefreshOptions(
          options.runtimeEnvironmentId,
          options.sshTargetId
        )
        await (ownerOptions.executionHostId
          ? fetchWorktrees(repo.id, { executionHostId: ownerOptions.executionHostId })
          : fetchWorktrees(repo.id))
        if (
          gen !== createGenRef.current ||
          requestHostToken !== hostTokenRef.current ||
          !mountedRef.current
        ) {
          return
        }
        const folderWorktree = useAppStore
          .getState()
          .worktreesByRepo[repo.id]?.find(
            (worktree) =>
              ownerOptions.executionHostId === undefined ||
              worktree.hostId === ownerOptions.executionHostId
          )
        if (folderWorktree) {
          activateAndRevealWorktree(folderWorktree.id, {
            sidebarRevealBehavior: 'auto',
            ...(ownerOptions.executionHostId
              ? { executionHostId: ownerOptions.executionHostId }
              : {})
          })
        }
        await markOnboardingProjectAdded('addedFolder')
        closeModal()
      }
    } catch (err) {
      if (
        gen !== createGenRef.current ||
        requestHostToken !== hostTokenRef.current ||
        !mountedRef.current
      ) {
        return
      }
      setCreateError(extractIpcErrorMessage(err, String(err)))
    } finally {
      // Why: only clear the loading state if this invocation is still current;
      // a superseded create must not flip the flag back off for a new flow.
      if (
        gen === createGenRef.current &&
        requestHostToken === hostTokenRef.current &&
        mountedRef.current
      ) {
        setIsCreating(false)
      }
    }
  }, [
    createName,
    createParent,
    createTarget,
    createOwner,
    createPrivate,
    createAutoInit,
    createScaffold,
    fetchWorktrees,
    mountedRef,
    closeModal,
    onGitRepoReady,
    options.runtimeEnvironmentId,
    options.sshTargetId
  ])

  return {
    createName,
    createParent,
    createError,
    isCreating,
    createTarget,
    createOwner,
    createPrivate,
    createAutoInit,
    createScaffold,
    forgeCreatedRepo,
    setCreateName,
    setCreateParent,
    setCreateError,
    setCreateTarget,
    setCreateOwner,
    setCreatePrivate,
    setCreateAutoInit,
    setCreateScaffold,
    resetCreateState,
    handlePickParent,
    handleCreate
  }
}
