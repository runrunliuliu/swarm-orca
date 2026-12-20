import React from 'react'
import { useAppStore } from '@/store'
import {
  readPeerLaunchReceipts,
  upsertPeerLaunchReceipt
} from '../../../shared/peer-launch-receipts'
import { getActiveRuntimeTarget } from '@/runtime/runtime-client-target'
import type {
  PeerComposeConfirmResult,
  PeerComposeDraftBody,
  PeerComposeDraftSummary,
  PeerComposeGap,
  PeerComposeOptionsResult,
  PeerComposePreset,
  PeerComposeResolution,
  PeerComposeScaffold
} from '../../../shared/peer-compose'
import {
  confirmPeerCompose,
  listPeerComposeDrafts,
  loadPeerComposeOptions,
  peerComposeOperationId,
  readPeerComposeDraft,
  runtimeTargetKey,
  readPeerComposeOperation,
  reviewPeerComposeDraft,
  savePeerComposeDraft,
  takePeerComposeDraftHandoff
} from '@/lib/peer-compose-client'
import { describeHostGapBlocker, hostComposeBlocked } from '@/lib/peer-compose-host-gaps'

/**
 * The composer's Peer mode, backed by `orchestration.peer-compose.v1` (issue #168).
 *
 * Four states, matching the four screens:
 *
 * 1. **create** — the task is edited here (prompt, repo, base ref, population, allowance, deadline,
 *    submission limit). Paths, SHAs, grants and the archive root are *not* fields; the host resolves
 *    them.
 * 2. **review** — `beginConfirm()` saves the draft and asks the host to resolve it read-only. The
 *    confirm surface shows what came back; nothing has started yet.
 * 3. **settings / host** — a host with no policy, no scaffold, no archive root or no handoff reports
 *    the specific gap from `options`/review. The button stays disabled and the draft is kept.
 * 4. **authorization** — a review that matched no approved grant returns a copyable request summary;
 *    this hook never mints one.
 *
 * The draft is host state: `draftId`/`revision` come back from the host, and a stale revision is
 * surfaced as a conflict instead of overwriting another window's edit.
 */

/**
 * `blocked` is a host that answered but cannot compose: `policy` is null, or the capability matrix
 * it reported is missing something every draft needs. It is distinct from `ready` because nothing
 * on the create screen can make such a host launchable, so offering the form would be the bug this
 * status exists to prevent (issue #185: the gaps used to be dropped while the status said `ready`).
 */
export type PeerComposeStatus =
  | 'idle'
  | 'loading'
  | 'unsupported'
  | 'unreachable'
  | 'blocked'
  | 'ready'

export type PeerComposeDraftState = 'unsaved' | 'dirty' | 'saved' | 'conflict'

export type PeerComposeHook = {
  status: PeerComposeStatus
  /** Policy summary the host offered; `null` while loading or when it has none. */
  options: PeerComposeOptionsResult | null
  presets: PeerComposePreset[]
  /** Shown by the launch-mode section: the chosen preset's population bound. */
  profile: { peers: { max: number } } | null
  gaps: PeerComposeGap[]
  issues: { field: string; message: string }[]
  blockMessage: string | null
  /** Named gaps the review returned; empty when the last review was launchable. */
  reviewGaps: PeerComposeGap[]
  /** What a blocked review lets a human copy to request approval; never an approval itself. */
  requestSummary: string | null
  /** Drafts saved on this execution host, so an import or a restart can be reopened. */
  savedDrafts: PeerComposeDraftSummary[]
  /** Open one of `savedDrafts` by id; a foreign id resolves against the host, not a local cache. */
  openSavedDraft: (draftId: string) => Promise<void>
  draftState: PeerComposeDraftState
  draftId: string | null
  revision: number | null
  presetId: string
  repoId: string
  baseRef: string
  /**
   * Registered starting commits for the currently selected repo (issue #190). Always the normalized
   * list: a legacy single `scaffoldSha` appears here as one candidate with id `default`, so the
   * screen has one shape for the 0 / 1 / many states.
   */
  scaffolds: PeerComposeScaffold[]
  /** The candidate the draft will name: the explicit choice, else the repo's `default`. */
  scaffoldId: string
  prompt: string
  boardEnabled: boolean
  peers: string
  maxWorkers: string
  durationMinutes: string
  deadlineAt: string
  budgetMaxSubmissions: string
  /** The host's read-only resolution of the saved draft; `null` until a review succeeds. */
  review: PeerComposeResolution | null
  /** Kept for the composer's existing "can create" gate; mirrors `review !== null`. */
  composition: { summary: { counts: PeerComposeResolution['population'] } } | null
  blockers: string[]
  reviewing: boolean
  saving: boolean
  confirming: boolean
  /** A transport or host error that is not a review gap; shown instead of being swallowed. */
  errorMessage: string | null
  launchResult: PeerComposeConfirmResult | null
  /** Re-read the operation this dialog submitted, for a lost response or a pending start. */
  checkOperation: () => Promise<void>
  setPresetId: (next: string) => void
  setRepoId: (next: string) => void
  setScaffoldId: (next: string) => void
  setBaseRef: (next: string) => void
  setPrompt: (next: string) => void
  setBoardEnabled: (next: boolean) => void
  setPeers: (next: string) => void
  setMaxWorkers: (next: string) => void
  setDurationMinutes: (next: string) => void
  setDeadlineAt: (next: string) => void
  setBudgetMaxSubmissions: (next: string) => void
  reloadProfile: () => void
  /** Save, then resolve read-only. Returns true when the host reviewed the draft. */
  beginConfirm: () => Promise<void>
  cancelConfirm: () => void
  launch: () => Promise<void>
}

function parseField(value: string, max: number): number | null {
  const trimmed = value.trim()
  if (!/^[0-9]+$/.test(trimmed)) {
    return null
  }
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null
}

/** Local field checks only; every host rule is re-applied by the review. */
function localIssues(args: {
  preset: PeerComposePreset | null
  repoId: string
  prompt: string
  peers: string
  maxWorkers: string
  durationMinutes: string
  budgetMaxSubmissions: string
  deadlineAt: string
}): string[] {
  const messages: string[] = []
  if (args.prompt.trim().length === 0) {
    messages.push('The task text is empty; a Peer trial needs the objective it was approved for.')
  }
  if (!args.preset) {
    messages.push('This host offers no Peer preset, so there is nothing to widen or pick.')
    return messages
  }
  if (args.repoId.trim().length === 0) {
    // The section states the empty list in place of a repo field; this keeps the primary action
    // blocked with a reason, instead of sending a draft that review can only refuse.
    messages.push(
      "This host's policy approves no repo, so a draft has no repository to launch in."
    )
  }
  if (parseField(args.peers, args.preset.peers.max) === null) {
    messages.push(`Peers must be a whole number from 1 to ${args.preset.peers.max}.`)
  }
  if (parseField(args.maxWorkers, 64) === null) {
    messages.push('max_workers must be a positive whole number.')
  }
  if (parseField(args.durationMinutes, args.preset.durationMinutes.max) === null) {
    messages.push(
      `The per-Worker allowance must be a whole number of minutes from 1 to ${args.preset.durationMinutes.max}.`
    )
  }
  if (parseField(args.budgetMaxSubmissions, args.preset.budget.maxSubmissions) === null) {
    messages.push(
      `The submission limit must be a whole number from 1 to ${args.preset.budget.maxSubmissions}.`
    )
  }
  if (!Number.isFinite(Date.parse(args.deadlineAt))) {
    messages.push('The absolute deadline must be a date and time with an explicit time zone.')
  }
  return messages
}

export function usePeerCompose(args: {
  active: boolean
  mode: 'single' | 'swarm' | 'peer' | 'mentored'
  onLaunched: () => void
}): PeerComposeHook {
  const settings = useAppStore((state) => state.settings)
  const setActiveView = useAppStore((state) => state.setActiveView)
  const fetchSettings = useAppStore((state) => state.fetchSettings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const target = React.useMemo(() => getActiveRuntimeTarget(settings), [settings])

  const [status, setStatus] = React.useState<PeerComposeStatus>('idle')
  const [options, setOptions] = React.useState<PeerComposeOptionsResult | null>(null)
  const [gaps, setGaps] = React.useState<PeerComposeGap[]>([])
  const [reviewGaps, setReviewGaps] = React.useState<PeerComposeGap[]>([])
  const [requestSummary, setRequestSummary] = React.useState<string | null>(null)
  const [savedDrafts, setSavedDrafts] = React.useState<PeerComposeDraftSummary[]>([])
  const [draftState, setDraftState] = React.useState<PeerComposeDraftState>('unsaved')
  const [draftId, setDraftId] = React.useState<string | null>(null)
  const [revision, setRevision] = React.useState<number | null>(null)
  const [presetId, setPresetIdField] = React.useState('')
  const [repoId, setRepoIdField] = React.useState('')
  // Empty means "this repo's registered default": the host applies the same rule, so an untouched
  // form and a saved draft spelling no id resolve to the same scaffold (issue #190).
  const [scaffoldId, setScaffoldIdField] = React.useState('')
  const [baseRef, setBaseRefField] = React.useState('main')
  const [prompt, setPromptField] = React.useState('')
  const [boardEnabled, setBoardEnabledField] = React.useState(true)
  const [peers, setPeersField] = React.useState('2')
  const [maxWorkers, setMaxWorkersField] = React.useState('2')
  const [durationMinutes, setDurationMinutesField] = React.useState('60')
  const [deadlineAt, setDeadlineAtField] = React.useState('')
  const [budgetMaxSubmissions, setBudgetField] = React.useState('1')
  const [review, setReview] = React.useState<PeerComposeResolution | null>(null)
  // The token is the host's binding between this review and the confirm; it is not an authorization
  // and it is never persisted, only carried from the reviewed result to the confirm call.
  const [reviewToken, setReviewToken] = React.useState<string | null>(null)
  const [reviewing, setReviewing] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [confirming, setConfirming] = React.useState(false)
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null)
  const [lastOperationId, setLastOperationId] = React.useState<string | null>(null)
  const [launchResult, setLaunchResult] = React.useState<PeerComposeConfirmResult | null>(null)
  // Every edit, reload or host switch invalidates in-flight work: a slow answer from the old form
  // (or the old host) must never install a review the user can then confirm.
  const generation = React.useRef(0)
  /**
   * Busy ownership, per kind.
   *
   * Why not the generation: editing a field bumps the generation (the answer is stale) but the
   * request still owns its own busy flag, so that `finally` must clear it. And a host switch or a
   * different draft must free the new surface immediately, while the old handler must not clear a
   * request the user has started since. A monotonically increasing per-kind attempt id gives both:
   * a late handler clears nothing (its id is stale) and a lifecycle change frees the flag itself.
   */
  const attemptSeq = React.useRef({ saving: 0, reviewing: 0, confirming: 0 })
  const beginAttempt = React.useCallback((kind: keyof typeof attemptSeq.current): number => {
    attemptSeq.current[kind] += 1
    return attemptSeq.current[kind]
  }, [])
  const ownsAttempt = React.useCallback(
    (kind: keyof typeof attemptSeq.current, attempt: number): boolean =>
      attemptSeq.current[kind] === attempt,
    []
  )
  /** Invalidate every in-flight request and free the surface it held. */
  const invalidateAttempts = React.useCallback((): void => {
    attemptSeq.current.saving += 1
    attemptSeq.current.reviewing += 1
    attemptSeq.current.confirming += 1
    setSaving(false)
    setReviewing(false)
    setConfirming(false)
  }, [])

  const presets = options?.policy?.presets ?? []
  const repoOptions = options?.policy?.repos ?? []
  const currentRepo =
    repoOptions.find((entry) => entry.repoId === repoId) ?? repoOptions[0] ?? null
  const scaffolds = currentRepo?.scaffolds ?? []
  // The effective choice, not the raw field: a draft opened with a stale id (or a repo switch) falls
  // back to the current repo's registered default exactly as the host would. The value shown by the
  // picker is the value the draft carries, so the screen never displays a candidate the review would
  // have to refuse with `scaffold_unknown`.
  const selectedScaffold =
    scaffolds.find((entry) => entry.scaffoldId === scaffoldId) ??
    scaffolds.find((entry) => entry.default === true) ??
    scaffolds[0] ??
    null
  const effectiveScaffoldId = selectedScaffold?.scaffoldId ?? ''
  const preset = React.useMemo(
    () => presets.find((entry) => entry.presetId === presetId) ?? presets[0] ?? null,
    [presetId, presets]
  )
  const refreshDrafts = React.useCallback(async (): Promise<void> => {
    const startedAt = generation.current
    try {
      const result = await listPeerComposeDrafts({ target })
      // A late list from a previous host (or a previous edit) must not replace the current one.
      if (generation.current !== startedAt) {
        return
      }
      setSavedDrafts(result.drafts)
    } catch {
      if (generation.current === startedAt) {
        // A host that cannot list drafts still composes; the list is a convenience, and the error
        // surfaces through `options`/`save` rather than as a second, competing message here.
        setSavedDrafts([])
      }
    }
  }, [target])

  const openDraft = React.useCallback(
    async (draftId: string): Promise<void> => {
      // Opening another draft invalidates everything the previous one owned: its review, its
      // pending operation and its launch result. Bumping the generation also discards any slower
      // answer that was still on its way from the host.
      generation.current += 1
      const startedAt = generation.current
      // A draft opened while a save/review/confirm was running must not inherit its busy state, and
      // the old handler must not clear the new surface's flags later.
      invalidateAttempts()
      setReview(null)
      setReviewToken(null)
      setReviewGaps([])
      setRequestSummary(null)
      setLaunchResult(null)
      setLastOperationId(null)
      try {
        const result = await readPeerComposeDraft({ target, draftId })
        if (generation.current !== startedAt) {
          return
        }
        const body = result.draft.body
        setDraftId(result.draft.draftId)
        setRevision(result.draft.revision)
        setPresetIdField(body.presetId)
        setRepoIdField(body.repoId)
        setScaffoldIdField(body.scaffoldId ?? '')
        setBaseRefField(body.baseRef)
        setPromptField(body.prompt)
        setBoardEnabledField(body.boardEnabled)
        setPeersField(String(body.peers))
        setMaxWorkersField(String(body.maxWorkers))
        setDurationMinutesField(String(body.durationMinutes))
        setDeadlineAtField(toDateTimeLocal(body.deadlineAt))
        setBudgetField(String(body.budgetMaxSubmissions))
        setDraftState('saved')
        setErrorMessage(null)
      } catch (error) {
        if (generation.current === startedAt) {
          setErrorMessage(describeError(error, 'The saved draft could not be opened on this host.'))
        }
      }
    },
    [invalidateAttempts, target]
  )

  const load = React.useCallback(async () => {
    generation.current += 1
    const startedAt = generation.current
    setStatus('loading')
    const result = await loadPeerComposeOptions({ target })
    if (generation.current !== startedAt) {
      // The user switched host or changed mode while the host was answering.
      return
    }
    if (result.state === 'loaded') {
      setOptions(result.options)
      setGaps(result.gaps)
      // Issue #185: an answer that carries gaps about the host itself is not a usable host. The
      // gaps stay in `gaps` and the status stops claiming `ready`, so the existing gap surface
      // renders them instead of a form whose Review button could only fail.
      setStatus(hostComposeBlocked(result.options) ? 'blocked' : 'ready')
      const firstPreset = result.options.policy?.presets[0]
      const firstRepo = result.options.policy?.repos[0]
      setPresetIdField((current) => current || (firstPreset?.presetId ?? ''))
      setRepoIdField((current) => current || (firstRepo?.repoId ?? ''))
      setBoardEnabledField((current) => (result.options.policy ? current : current))
      setPeersField((current) => String(firstPreset?.peers.suggested ?? current))
      setMaxWorkersField((current) => String(firstPreset?.peers.suggested ?? current))
      setDurationMinutesField((current) => String(firstPreset?.durationMinutes.suggested ?? current))
      setBudgetField((current) => String(firstPreset?.budget.maxSubmissions ?? current))
      setDeadlineAtField((current) => current || defaultDeadline())
      // Listed before the handoff opens a draft, so the list is not invalidated by that open's
      // generation bump: the user should see both the draft they were handed and the others.
      await refreshDrafts()
      if (generation.current !== startedAt) {
        // The user switched host while this load was listing drafts. Consuming the handoff now
        // would read a draft from the host they left and install it over the new host's state.
        return
      }
      // A handoff from Settings is one click, not a persisted preference: it is bound to this host,
      // consumed once, and the draft is read back from the host so the form shows the host's copy.
      const handoff = takePeerComposeDraftHandoff(target)
      if (handoff) {
        await openDraft(handoff.draftId)
      }
      return
    }
    setOptions(null)
    setGaps(result.gaps)
    setStatus(result.state)
  }, [openDraft, refreshDrafts, target])

  // Switching the execution host is not "the same draft somewhere else": draft ids, revisions,
  // tokens and operations belong to one host DB, so the form starts over instead of carrying a
  // review that would be confirmed against the wrong host. The first observed host is not a switch
  // — `load` owns that mount — so only a *changed* key invalidates in-flight work.
  const lastTargetKey = React.useRef<string | null>(null)
  React.useEffect(() => {
    const key = runtimeTargetKey(target)
    const previous = lastTargetKey.current
    lastTargetKey.current = key
    if (previous === null || previous === key) {
      return
    }
    generation.current += 1
    // The new host starts idle: busy flags belong to requests that ran against the previous host.
    invalidateAttempts()
    setDraftId(null)
    setRevision(null)
    // A scaffold id belongs to one host's policy; carrying it across a host switch would either
    // resolve to a coincidentally named candidate or be refused as unknown.
    setScaffoldIdField('')
    setReview(null)
    setReviewToken(null)
    setReviewGaps([])
    setRequestSummary(null)
    setLaunchResult(null)
    setLastOperationId(null)
    setErrorMessage(null)
    setDraftState('unsaved')
  }, [invalidateAttempts, target])

  React.useEffect(() => {
    if (!args.active || args.mode !== 'peer') {
      return
    }
    void load()
  }, [args.active, args.mode, load])

  React.useEffect(() => {
    if (preset) {
      setMaxWorkersField((current) => (current === '' ? String(preset.peers.suggested) : current))
    }
  }, [preset])

  const draftBody = React.useMemo((): PeerComposeDraftBody | null => {
    if (!preset) {
      return null
    }
    const parsedPeers = parseField(peers, preset.peers.max)
    const parsedWorkers = parseField(maxWorkers, 64)
    const parsedDuration = parseField(durationMinutes, preset.durationMinutes.max)
    const parsedBudget = parseField(budgetMaxSubmissions, preset.budget.maxSubmissions)
    if (
      parsedPeers === null ||
      parsedWorkers === null ||
      parsedDuration === null ||
      parsedBudget === null ||
      prompt.trim().length === 0 ||
      !Number.isFinite(Date.parse(deadlineAt))
    ) {
      return null
    }
    return {
      presetId: preset.presetId,
      repoId,
      baseRef: baseRef.trim(),
      prompt,
      boardEnabled,
      peers: parsedPeers,
      maxWorkers: parsedWorkers,
      durationMinutes: parsedDuration,
      deadlineAt: new Date(deadlineAt).toISOString(),
      budgetMaxSubmissions: parsedBudget,
      taskRecordId: null,
      ...(effectiveScaffoldId === '' ? {} : { scaffoldId: effectiveScaffoldId })
    }
  }, [
    baseRef,
    boardEnabled,
    budgetMaxSubmissions,
    deadlineAt,
    durationMinutes,
    effectiveScaffoldId,
    maxWorkers,
    peers,
    preset,
    prompt,
    repoId
  ])

  const issues = React.useMemo(
    () =>
      localIssues({
        preset,
        repoId,
        prompt,
        peers,
        maxWorkers,
        durationMinutes,
        budgetMaxSubmissions,
        deadlineAt
      }).map((message) => ({ field: 'form', message })),
    [budgetMaxSubmissions, deadlineAt, durationMinutes, maxWorkers, peers, preset, prompt, repoId]
  )

  /**
   * What blocks *asking the host for a review*. A review's own gaps are deliberately not here: they
   * are the host's answer about a draft that was already submitted, and folding them in would
   * disable the very button that starts a fresh review after a failure.
   */
  const blockers = React.useMemo(() => {
    if (status !== 'ready') {
      return gaps.map(describeHostGapBlocker)
    }
    return issues.map((issue) => issue.message)
  }, [gaps, issues, status])

  const markDirty = React.useCallback(() => {
    generation.current += 1
    setReview(null)
    setReviewGaps([])
    setLaunchResult(null)
    setErrorMessage(null)
    setDraftState((current) => {
      if (current === 'saved') {
        return 'dirty'
      }
      return current === 'conflict' ? 'conflict' : 'dirty'
    })
  }, [])

  const setter = React.useCallback(
    <T,>(set: React.Dispatch<React.SetStateAction<T>>) =>
      (next: T): void => {
        set(next)
        markDirty()
      },
    [markDirty]
  )

  const save = React.useCallback(async (): Promise<{ draftId: string; revision: number } | null> => {
    if (!draftBody) {
      return null
    }
    const startedAt = generation.current
    const attempt = beginAttempt('saving')
    setSaving(true)
    try {
      const saved = await savePeerComposeDraft({
        target,
        draftId,
        expectedRevision: revision,
        draft: draftBody
      })
      if (generation.current !== startedAt) {
        // The host wrote a revision for the body that was submitted, but the user has edited (or
        // switched host) since. Installing that revision would let the next save CAS against text
        // the screen no longer shows, so the draft is left as unsaved changes instead.
        setDraftState('dirty')
        return null
      }
      setDraftId(saved.draft.draftId)
      setRevision(saved.draft.revision)
      setDraftState('saved')
      setGaps((current) => current.filter((gap) => gap.code !== 'draft_revision_conflict'))
      return { draftId: saved.draft.draftId, revision: saved.draft.revision }
    } catch (error) {
      if (generation.current !== startedAt) {
        return null
      }
      if (isRevisionConflict(error)) {
        setDraftState('conflict')
        setErrorMessage(
          'Another window saved this draft first. Reload it before applying your edit; nothing was overwritten.'
        )
      } else {
        // A failed save is visible: silently returning null would read as "nothing happened" while
        // the user's text looks saved on screen.
        setErrorMessage(describeError(error, 'The draft could not be saved on the host.'))
      }
      return null
    } finally {
      // The request that owns the flag clears it — not the one that merely outlived it.
      if (ownsAttempt('saving', attempt)) {
        setSaving(false)
      }
    }
  }, [beginAttempt, draftBody, draftId, ownsAttempt, revision, target])

  const beginConfirm = React.useCallback(async (): Promise<void> => {
    if (blockers.length > 0 || !draftBody || reviewing) {
      return
    }
    const startedAt = generation.current
    const attempt = beginAttempt('reviewing')
    setErrorMessage(null)
    setReviewing(true)
    try {
      const saved = await save()
      if (!saved) {
        return
      }
      const reviewed = await reviewPeerComposeDraft({
        target,
        draftId: saved.draftId,
        revision: saved.revision
      })
      if (generation.current !== startedAt) {
        // The form, the host or the draft changed while the host was resolving: this answer names a
        // resolution the user is no longer looking at.
        return
      }
      if (reviewed.outcome === 'reviewed') {
        setReview(reviewed.review)
        setReviewToken(reviewed.reviewToken)
        setReviewGaps([])
        setRequestSummary(null)
        return
      }
      setReview(null)
      setReviewToken(null)
      setReviewGaps(reviewed.gaps)
      setRequestSummary(reviewed.requestSummary)
    } catch (error) {
      if (generation.current === startedAt) {
        setErrorMessage(describeError(error, 'The review could not be completed.'))
      }
    } finally {
      if (ownsAttempt('reviewing', attempt)) {
        setReviewing(false)
      }
    }
  }, [beginAttempt, blockers.length, draftBody, ownsAttempt, reviewing, save, target])

  const cancelConfirm = React.useCallback(() => {
    setReview(null)
    setReviewToken(null)
    setReviewGaps([])
  }, [])

  const applyOutcome = React.useCallback(
    (result: PeerComposeConfirmResult): void => {
      setLaunchResult(result)
      setLastOperationId(result.operationId)
      if (result.state === 'completed') {
        // Only a recorded launch closes the dialog: acceptance is read later through the Runs view.
        setReview(null)
        setReviewToken(null)
        setReviewGaps([])
        // The Runs view reopens a trial from the caller's own acceptance record, exactly as the
        // old `peerLaunch` path did; live state still comes from `peerStatus`.
        const receipt = result.launch?.receipt ?? null
        if (receipt) {
          void updateSettings({
            peerLaunchReceipts: upsertPeerLaunchReceipt(
              readPeerLaunchReceipts(settings?.peerLaunchReceipts),
              {
                launchId: result.launch?.launchId ?? '',
                planSha256: result.launch?.planSha256 ?? '',
                trialId: receipt.trialId,
                workingDir: result.launch?.trialDir ?? '',
                archiveDir: result.launch?.archiveRoot ?? '',
                peers: receipt.peers,
                runs: receipt.runs,
                worktrees: receipt.worktrees,
                workerLimit: receipt.workerLimit,
                boardEnabled: receipt.boardEnabled,
                evaluator: receipt.evaluator,
                acceptedAt: receipt.acceptedAt,
                profileId: receipt.presetId
              }
            )
          })
        }
        setActiveView('runs')
        args.onLaunched()
        return
      }
      // `pending` and `failed` stay here with the draft, the gaps and the operation id, so the user
      // can query the operation or review again instead of losing the failure with the dialog.
      // A failure also drops the review token: confirming it again would replay the same refused
      // attempt, while a new review is what actually re-resolves the host state.
      setReviewGaps(result.gaps)
      if (result.state === 'failed') {
        setReview(null)
        setReviewToken(null)
      }
    },
    [args, setActiveView, settings?.peerLaunchReceipts, updateSettings]
  )

  const launch = React.useCallback(async (): Promise<void> => {
    if (!review || reviewToken === null || !draftId || revision === null || confirming) {
      return
    }
    const startedAt = generation.current
    const attempt = beginAttempt('confirming')
    const operationId = peerComposeOperationId(draftId, revision, reviewToken)
    setConfirming(true)
    setErrorMessage(null)
    try {
      const result = await confirmPeerCompose({
        target,
        draftId,
        revision,
        reviewToken,
        operationId
      })
      if (generation.current !== startedAt) {
        // The draft or host changed while this confirmation was in flight. Its outcome belongs to
        // the attempt the user started, on the host that ran it — not to what is on screen now. Do
        // not install an operation pointer here: `checkOperation` would resolve it against the new
        // host and report the wrong trial, and the new draft must not inherit this state. The id is
        // named in the message so a human can look it up on the original host.
        setErrorMessage(
          `The previous confirmation finished after this draft or host changed. It was not applied here. To recover it, query operation ${operationId} on the execution host that ran it.`
        )
        return
      }
      applyOutcome(result)
    } catch (error) {
      // A transport failure is not a failed launch and must not look like one: whether the trial
      // started is unknown until the operation is read back by the same id on the same host.
      if (generation.current !== startedAt) {
        setErrorMessage(
          `The previous confirmation failed to answer after this draft or host changed. It was not applied here. To recover it, query operation ${operationId} on the execution host that ran it.`
        )
        return
      }
      setErrorMessage(describeError(error, 'The confirmation did not return a result.'))
      setLastOperationId(operationId)
    } finally {
      // Only the attempt that owns the visible state may clear its busy flag; a late handler from
      // another host must not unlock a confirmation the user started since.
      if (ownsAttempt('confirming', attempt)) {
        setConfirming(false)
      }
    }
  }, [
    applyOutcome,
    beginAttempt,
    confirming,
    draftId,
    ownsAttempt,
    review,
    reviewToken,
    revision,
    target
  ])

  const checkOperation = React.useCallback(async (): Promise<void> => {
    if (lastOperationId === null) {
      return
    }
    const startedAt = generation.current
    const attempt = beginAttempt('confirming')
    setConfirming(true)
    setErrorMessage(null)
    try {
      const result = await readPeerComposeOperation({ target, operationId: lastOperationId })
      if (generation.current !== startedAt) {
        setErrorMessage(
          'The operation read back after this draft or host changed. Reopen it from the saved drafts list on the host that ran it.'
        )
        return
      }
      applyOutcome(result)
    } catch (error) {
      if (generation.current !== startedAt) {
        return
      }
      setErrorMessage(describeError(error, 'The operation could not be read back.'))
    } finally {
      if (ownsAttempt('confirming', attempt)) {
        setConfirming(false)
      }
    }
  }, [applyOutcome, beginAttempt, lastOperationId, ownsAttempt, target])

  return {
    status,
    options,
    presets,
    profile: preset ? { peers: { max: preset.peers.max } } : null,
    gaps,
    issues,
    blockMessage: blockers[0] ?? null,
    reviewGaps,
    requestSummary,
    savedDrafts,
    openSavedDraft: openDraft,
    draftState,
    draftId,
    revision,
    presetId: preset?.presetId ?? '',
    repoId,
    scaffolds,
    scaffoldId: effectiveScaffoldId,
    baseRef,
    prompt,
    boardEnabled,
    peers,
    maxWorkers,
    durationMinutes,
    deadlineAt,
    budgetMaxSubmissions,
    review,
    composition: review ? { summary: { counts: review.population } } : null,
    blockers,
    reviewing,
    saving,
    confirming,
    errorMessage,
    launchResult,
    checkOperation,
    setPresetId: setter(setPresetIdField),
    setRepoId: setter(setRepoIdField),
    setScaffoldId: setter(setScaffoldIdField),
    setBaseRef: setter(setBaseRefField),
    setPrompt: setter(setPromptField),
    setBoardEnabled: setter(setBoardEnabledField),
    setPeers: setter(setPeersField),
    setMaxWorkers: setter(setMaxWorkersField),
    setDurationMinutes: setter(setDurationMinutesField),
    setDeadlineAt: setter(setDeadlineAtField),
    setBudgetMaxSubmissions: setter(setBudgetField),
    reloadProfile: () => {
      void fetchSettings()
      void load()
    },
    beginConfirm,
    cancelConfirm,
    launch
  }
}

/** An absolute ISO instant as the `datetime-local` value the form edits. */
function toDateTimeLocal(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) {
    return defaultDeadline()
  }
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(
    parsed.getHours()
  )}:${pad(parsed.getMinutes())}`
}

function defaultDeadline(): string {
  // Eight hours out, formatted for a `datetime-local` input; the host stores the absolute instant.
  const target = new Date(Date.now() + 8 * 3_600_000)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(
    target.getHours()
  )}:${pad(target.getMinutes())}`
}

function describeError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : ''
  return message.length > 0 ? `${fallback} ${message}` : fallback
}

function isRevisionConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('peer_compose_draft_revision_conflict')
}
