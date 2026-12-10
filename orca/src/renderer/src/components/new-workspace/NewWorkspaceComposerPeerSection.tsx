import React from 'react'
import type { PeerComposeHook } from '@/hooks/use-peer-compose'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { PeerLocalSetup } from '../settings/PeerLocalSetup'
import { NewWorkspaceComposerPeerBoardGuidance } from './NewWorkspaceComposerPeerBoardGuidance'
import { NewWorkspaceComposerPeerHostGapPanel } from './NewWorkspaceComposerPeerHostGapPanel'
import { NewWorkspaceComposerPeerTargetFields } from './NewWorkspaceComposerPeerTargetFields'

/**
 * The composer's Peer mode (issue #168, design §6 screens A/B/D).
 *
 * Screen A is this form: the task text, the approved repo, the base ref a human picked, and the
 * four numbers a human chooses. It has **no** path, hash, grant or JSON field — those are host
 * facts, and typing them per task is the bug this replaces.
 *
 * Screen B is the review panel: the resolution the host returned, including directories that are
 * not created yet. Screen D is the gap list: which check failed (configuration, scaffold, archive,
 * authorization) and a request summary a human can copy. Copying is not submitting an approval.
 *
 * The panel never presents a launch as done: acceptance is read later through the Runs view.
 */
export function NewWorkspaceComposerPeerSection({
  peer,
  peersMax
}: {
  peer: PeerComposeHook
  /** The preset's approved population bound, shown so a typo is visible as wrong. */
  peersMax: number | null
}): React.JSX.Element {
  const review = peer.review
  const [copied, setCopied] = React.useState(false)
  const [draftToOpen, setDraftToOpen] = React.useState('')
  const openSettingsTarget = useAppStore((state) => state.openSettingsTarget)
  const openSettingsPage = useAppStore((state) => state.openSettingsPage)
  const closeModal = useAppStore((state) => state.closeModal)
  const hostGaps = peer.gaps
  // Issue #185: what the host says about *itself* is not the answer to "may this draft launch"
  // (that is `reviewGaps`, returned by a review). It gets its own panel, and it is shown before the
  // form as well, so an unusable host cannot look like a form that is merely incomplete.
  const hostBlocked = peer.status !== 'ready'
  const presetKnown = peer.profile !== null

  const copyRequest = React.useCallback(() => {
    const text = peer.requestSummary
    if (!text) {
      return
    }
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }, [peer.requestSummary])

  return (
    <div className="space-y-2.5 pt-2.5" data-new-workspace-peer>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {translate('components.new.workspace.peer.taskTitle', 'Task')}
        </span>
        <span className="text-[11.5px] text-muted-foreground" data-peer-draft-state>
          {peer.draftState === 'saved'
            ? translate(
                'components.new.workspace.peer.draftSaved',
                'Draft saved on the host (revision {{revision}})'
              ).replace('{{revision}}', String(peer.revision ?? 1))
            : peer.draftState === 'dirty'
              ? translate('components.new.workspace.peer.draftDirty', 'Unsaved changes')
              : peer.draftState === 'conflict'
                ? translate(
                    'components.new.workspace.peer.draftConflict',
                    'Another window saved this draft first. Reload before editing again.'
                  )
                : translate('components.new.workspace.peer.draftNew', 'New draft')}
        </span>
        {/* Why a link here: the host policy this form depends on lives in Settings, and a blocked
            launch should be one click from the page that names what the host is missing. It sets the
            target *and* opens the page, like the composer's other Settings links: `openSettingsTarget`
            only records where to land and the target is consumed inside the already-mounted Settings
            page, so setting it alone would do nothing visible and ambush the next Settings open. */}
        <button
          type="button"
          data-peer-swarm-settings
          className="h-6 shrink-0 rounded-md border border-border/60 px-1.5 text-[11.5px] text-muted-foreground hover:bg-muted/40 hover:text-foreground"
          onClick={() => {
            openSettingsTarget({ pane: 'peer-swarm', repoId: null })
            openSettingsPage()
            closeModal()
          }}
        >
          {translate('components.new.workspace.peer.settingsLink', 'Peer Swarm settings')}
        </button>
      </div>

      {peer.status === 'ready' && peer.savedDrafts.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5" data-peer-saved-drafts>
          <label className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.savedDrafts', 'Saved drafts on this host')}
            <select
              aria-label={translate(
                'components.new.workspace.peer.savedDrafts',
                'Saved drafts on this host'
              )}
              value={draftToOpen}
              onChange={(event) => setDraftToOpen(event.target.value)}
              className="ml-1 h-6 max-w-[16rem] rounded-md border border-border/60 bg-transparent px-1 text-[11.5px]"
            >
              <option value="">
                {translate('components.new.workspace.peer.savedDraftsPick', 'Choose a draft…')}
              </option>
              {peer.savedDrafts.map((draft) => (
                <option key={draft.draftId} value={draft.draftId}>
                  {draft.promptExcerpt || draft.draftId} · r{draft.revision}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40 disabled:opacity-50"
            disabled={draftToOpen === ''}
            onClick={() => void peer.openSavedDraft(draftToOpen)}
          >
            {translate('components.new.workspace.peer.openDraft', 'Open')}
          </button>
        </div>
      ) : null}

      {(peer.options?.policy?.policyId === 'orca-local-peer' ||
        hostGaps.some((gap) => gap.code === 'policy_unconfigured')) && (
        <PeerLocalSetup
          creatingTask
          onSaved={(repoId) => {
            if (repoId) peer.setRepoId(repoId)
            peer.reloadProfile()
          }}
        />
      )}
      {hostBlocked ? (
        <NewWorkspaceComposerPeerHostGapPanel peer={peer} loading={peer.status === 'loading'} />
      ) : (
        <>
          {/* A host can answer with a usable policy and still report a gap; it is stated before the
              form rather than after Review, because Review is not where a host fact gets fixed. */}
          {hostGaps.length > 0 ? (
            <NewWorkspaceComposerPeerHostGapPanel peer={peer} loading={false} />
          ) : null}
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">
              {translate('components.new.workspace.peer.taskText', 'Task for every Peer')}
            </span>
            <textarea
              aria-label={translate(
                'components.new.workspace.peer.taskText',
                'Task for every Peer'
              )}
              value={peer.prompt}
              onChange={(event) => peer.setPrompt(event.target.value)}
              rows={3}
              className="w-full resize-y rounded-md border border-border/60 bg-transparent px-2 py-1.5 text-[12.5px]"
              placeholder={translate(
                'components.new.workspace.peer.taskPlaceholder',
                'The objective this trial was approved for. Peer launchers do not invent one.'
              )}
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <NewWorkspaceComposerPeerTargetFields peer={peer} />
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">
                {translate('components.new.workspace.peer.baseRef', 'Base ref')}
              </span>
              <input
                aria-label={translate('components.new.workspace.peer.baseRef', 'Base ref')}
                value={peer.baseRef}
                onChange={(event) => peer.setBaseRef(event.target.value)}
                className="h-7 w-full rounded-md border border-border/60 bg-transparent px-1.5 text-[12px]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">
                {translate('components.new.workspace.peer.deadline', 'Absolute deadline')}
              </span>
              <input
                aria-label={translate(
                  'components.new.workspace.peer.deadline',
                  'Absolute deadline'
                )}
                type="datetime-local"
                value={peer.deadlineAt}
                onChange={(event) => peer.setDeadlineAt(event.target.value)}
                className="h-7 w-full rounded-md border border-border/60 bg-transparent px-1.5 text-[12px]"
              />
            </label>
          </div>

          {/* Issue #185: without a preset these bounds have no source, so showing the form defaults
              would present an invented approval (peers 2, 60 minutes, one submission) as the host's. */}
          {presetKnown ? (
            <div className="flex flex-wrap items-baseline gap-3">
              <label className="flex items-baseline gap-1.5 text-xs text-muted-foreground">
                {translate('components.new.workspace.peer.peers', 'Peers')}
                <input
                  aria-label={translate('components.new.workspace.peer.peers', 'Peers')}
                  value={peer.peers}
                  onChange={(event) => peer.setPeers(event.target.value)}
                  className="h-6 w-12 rounded-md border border-border/60 bg-transparent px-1 text-[12px]"
                />
                {peersMax !== null ? (
                  <span className="text-[11px] opacity-70">/ {peersMax}</span>
                ) : null}
              </label>
              <label className="flex items-baseline gap-1.5 text-xs text-muted-foreground">
                {translate('components.new.workspace.peer.maxWorkers', 'max_workers')}
                <input
                  aria-label={translate('components.new.workspace.peer.maxWorkers', 'max_workers')}
                  value={peer.maxWorkers}
                  onChange={(event) => peer.setMaxWorkers(event.target.value)}
                  className="h-6 w-12 rounded-md border border-border/60 bg-transparent px-1 text-[12px]"
                />
              </label>
              <label className="flex items-baseline gap-1.5 text-xs text-muted-foreground">
                {translate('components.new.workspace.peer.minutes', 'Minutes / Worker')}
                <input
                  aria-label={translate(
                    'components.new.workspace.peer.minutes',
                    'Minutes / Worker'
                  )}
                  value={peer.durationMinutes}
                  onChange={(event) => peer.setDurationMinutes(event.target.value)}
                  className="h-6 w-12 rounded-md border border-border/60 bg-transparent px-1 text-[12px]"
                />
              </label>
              <label className="flex items-baseline gap-1.5 text-xs text-muted-foreground">
                {translate('components.new.workspace.peer.submissions', 'Submission limit')}
                <input
                  aria-label={translate(
                    'components.new.workspace.peer.submissions',
                    'Submission limit'
                  )}
                  value={peer.budgetMaxSubmissions}
                  onChange={(event) => peer.setBudgetMaxSubmissions(event.target.value)}
                  className="h-6 w-12 rounded-md border border-border/60 bg-transparent px-1 text-[12px]"
                />
              </label>
            </div>
          ) : null}

          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={peer.boardEnabled}
              onChange={(event) => peer.setBoardEnabled(event.target.checked)}
            />
            {translate('components.new.workspace.peer.board', 'Board ON (one team Run)')}
          </label>

          {/* Issue #193: Board ON shares a Board but tells a Worker nothing. This writes the fixed block
              into the task text the user can see, so the existing draft/plan hash covers it. Explicit
              only: ON never edits the prompt, OFF neither strips nor re-adds it. */}
          <NewWorkspaceComposerPeerBoardGuidance
            boardEnabled={peer.boardEnabled}
            prompt={peer.prompt}
            setPrompt={peer.setPrompt}
          />

          <p className="text-[11px] text-muted-foreground">
            {translate(
              'components.new.workspace.peer.hostResolved',
              'Paths, the base commit, the scaffold, the grant and the archive root are resolved by this execution host. The submission limit is a count, not a currency.'
            )}
          </p>

          {peer.blockers.length > 0 ? (
            <ul
              className="list-disc space-y-0.5 rounded-md border border-border/60 px-4 py-1.5 text-[11.5px] text-muted-foreground"
              data-peer-blockers
            >
              {peer.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          ) : null}

          {peer.draftState === 'conflict' ? (
            <button
              type="button"
              className="h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40"
              onClick={peer.reloadProfile}
            >
              {translate('components.new.workspace.peer.reloadDraft', 'Reload the saved draft')}
            </button>
          ) : null}

          {peer.reviewGaps.length > 0 ? (
            <div
              className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5"
              data-peer-review-gaps
            >
              <p className="text-[12px] font-medium text-destructive">
                {translate(
                  'components.new.workspace.peer.reviewGapsTitle',
                  'The host blocked this draft at review:'
                )}
              </p>
              <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-destructive">
                {peer.reviewGaps.map((gap) => (
                  <li key={`${gap.code}:${gap.field ?? gap.message}`}>
                    <span className="font-medium">{gap.code}</span>: {gap.message}
                  </li>
                ))}
              </ul>
              {peer.requestSummary ? (
                <button
                  type="button"
                  className="h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40"
                  onClick={copyRequest}
                >
                  {copied
                    ? translate('components.new.workspace.peer.copied', 'Copied')
                    : translate(
                        'components.new.workspace.peer.copyRequest',
                        'Copy request summary'
                      )}
                </button>
              ) : null}
              <p className="text-[11px] text-muted-foreground">
                {translate(
                  'components.new.workspace.peer.copyHint',
                  'Copying prepares a request. It does not submit an approval, and no grant was minted.'
                )}
              </p>
            </div>
          ) : null}

          {review !== null ? (
            <div
              className="space-y-1.5 rounded-md border border-border/60 px-2 py-1.5"
              data-peer-review
            >
              <p className="text-[12px] font-medium">
                {translate('components.new.workspace.peer.reviewTitle', 'Ready to review')}
              </p>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11.5px] text-muted-foreground">
                <dt>{translate('components.new.workspace.peer.reviewBase', 'Base commit')}</dt>
                <dd className="font-mono">{review.repo.baseSha.slice(0, 12)}</dd>
                <dt>{translate('components.new.workspace.peer.reviewScaffold', 'Scaffold')}</dt>
                <dd className="font-mono">
                  {review.scaffold.scaffoldId} · {review.scaffold.sha.slice(0, 12)}
                </dd>
                <dt>
                  {translate('components.new.workspace.peer.reviewRuns', 'Runs / controllers')}
                </dt>
                <dd>
                  {review.population.runs} / {review.population.controllers}
                </dd>
                <dt>{translate('components.new.workspace.peer.reviewDeadline', 'Deadline')}</dt>
                <dd>{new Date(review.deadlineAt).toLocaleString()}</dd>
                <dt>{translate('components.new.workspace.peer.reviewGrants', 'Grants')}</dt>
                <dd>{review.grants.length}</dd>
              </dl>
              <details className="text-[11.5px] text-muted-foreground">
                <summary className="cursor-pointer">
                  {translate('components.new.workspace.peer.technical', 'Directories and policy')}
                </summary>
                <p className="mt-1 break-all font-mono text-[11px]">
                  {review.directories.trialDir}
                </p>
                <p className="break-all font-mono text-[11px]">{review.directories.archiveRoot}</p>
                <p className="mt-1">
                  {translate('components.new.workspace.peer.policy', 'Policy')}:{' '}
                  {review.policy.policyId} · {review.preset.label}
                </p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {review.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              </details>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="h-7 rounded-md bg-primary px-2 text-[12px] font-medium text-primary-foreground disabled:opacity-50"
                  disabled={peer.confirming}
                  onClick={() => void peer.launch()}
                >
                  {translate(
                    'components.new.workspace.peer.confirmLaunch',
                    'Confirm and start {{peers}} Peer(s)'
                  ).replace('{{peers}}', String(review.population.peers))}
                </button>
                <button
                  type="button"
                  className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
                  onClick={peer.cancelConfirm}
                >
                  {translate('components.new.workspace.peer.cancel', 'Back to the draft')}
                </button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                {translate(
                  'components.new.workspace.peer.notAutomatic',
                  'This starts the trial only. It does not merge, deploy or approve anything else.'
                )}
              </p>
            </div>
          ) : null}

          {peer.errorMessage ? (
            <p className="text-[11.5px] text-destructive" data-peer-error>
              {peer.errorMessage}
            </p>
          ) : null}

          {peer.launchResult ? (
            <div className="space-y-1" data-peer-launch-result>
              <p
                className={
                  peer.launchResult.state === 'completed'
                    ? 'text-[11.5px] text-muted-foreground'
                    : 'text-[11.5px] text-amber-600 dark:text-amber-400'
                }
              >
                {peer.launchResult.message}
              </p>
              {peer.launchResult.state !== 'completed' ? (
                <button
                  type="button"
                  className="h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40 disabled:opacity-50"
                  disabled={peer.confirming}
                  onClick={() => void peer.checkOperation()}
                >
                  {translate(
                    'components.new.workspace.peer.checkOperation',
                    'Check this operation again'
                  )}
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
