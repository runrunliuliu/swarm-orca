import React from 'react'
import type { PeerLaunchComposer } from '@/hooks/use-peer-launch-composer'
import { formatObservedAt } from '@/lib/peer-runs-projection'
import { translate } from '@/i18n/i18n'

/**
 * The composer's Peer Swarm mode (D6, #141; design §3.5A).
 *
 * The submit chain is exactly the frozen one: **validate → show the resolved trial, its counts and
 * the authorization it carries → confirm → launch**. Nothing is launched from a field change, and
 * nothing is defaulted into an approval: peers/max_workers/time limit are form values, while the
 * budget, deadline, grants and evaluator come from the host profile named in Settings.
 *
 * The mode is deliberately not a third "global default": a stale global "always Peer" would change
 * what every later workspace create does.
 */
export function NewWorkspaceComposerPeerSection({
  peer,
  peersMax
}: {
  peer: PeerLaunchComposer
  /** The profile's approved population bound; the field shows it, so a typo is visible as wrong. */
  peersMax: number | null
}): React.JSX.Element {
  const composition = peer.composition
  const counts = composition?.summary.counts ?? null
  const blocked = peer.status !== 'loaded' || peer.blockers.length > 0

  return (
    <div className="space-y-2 pt-2.5" data-new-workspace-peer>
      <div className="flex items-baseline gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {translate('components.new.workspace.peer.profile', 'Launch profile')}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12px]">
          {peer.profile
            ? peer.profile.profileId
            : translate(
                'components.new.workspace.peer.profileMissing',
                'not configured in Settings'
              )}
        </span>
        <button
          type="button"
          className="h-6 shrink-0 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40"
          onClick={peer.reloadProfile}
        >
          {translate('components.new.workspace.peer.reload', 'Reload')}
        </button>
      </div>

      {peer.status === 'blocked' ? (
        <div className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5">
          <p className="text-[12px] text-destructive">{peer.blockMessage}</p>
          {peer.issues.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-destructive">
              {peer.issues.map((issue) => (
                <li key={`${issue.field}:${issue.message}`}>
                  <span className="font-medium">{issue.field}</span>: {issue.message}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="text-[11.5px] text-muted-foreground">
            {translate(
              'components.new.workspace.peer.profileHint',
              'Paste the profile JSON document in Settings → Orchestration. This build never ships a profile, a grant or an archive directory.'
            )}
          </p>
        </div>
      ) : null}

      {peer.profile ? (
        <>
          <div className="flex flex-wrap items-baseline gap-3">
            <label className="flex items-baseline gap-1.5 text-xs text-muted-foreground">
              {translate('components.new.workspace.peer.peers', 'Peers')}
              <input
                aria-label={translate('components.new.workspace.peer.peers', 'Peers')}
                value={peer.peers}
                onChange={(event) => peer.setPeers(event.target.value)}
                inputMode="numeric"
                autoComplete="off"
                className="h-7 w-14 rounded-md border border-input bg-input/30 px-2 text-right text-[13px] tabular-nums outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
              />
            </label>
            <span className="text-[11.5px] text-muted-foreground">
              {translate('components.new.workspace.peer.peersBound', '1–{{value0}} approved', {
                value0: String(peersMax ?? peer.profile.peers.max)
              })}
            </span>
            <div
              role="group"
              aria-label={translate('components.new.workspace.peer.board', 'Shared Board')}
              className="flex gap-0.5 rounded-md border border-input bg-input/30 p-0.5"
            >
              {[true, false].map((enabled) => (
                <button
                  key={String(enabled)}
                  type="button"
                  aria-pressed={peer.boardEnabled === enabled}
                  className={`h-6 rounded-[5px] px-2 text-[11.5px] ${
                    peer.boardEnabled === enabled
                      ? 'bg-primary font-medium text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                  onClick={() => peer.setBoardEnabled(enabled)}
                >
                  {enabled
                    ? translate('components.new.workspace.peer.boardOn', 'Board ON')
                    : translate('components.new.workspace.peer.boardOff', 'Board OFF')}
                </button>
              ))}
            </div>
            <label className="flex items-baseline gap-1.5 text-xs text-muted-foreground">
              {translate('components.new.workspace.peer.maxWorkers', 'max_workers')}
              <input
                aria-label={translate('components.new.workspace.peer.maxWorkers', 'max_workers')}
                value={peer.maxWorkers}
                onChange={(event) => peer.setMaxWorkers(event.target.value)}
                inputMode="numeric"
                autoComplete="off"
                className="h-7 w-14 rounded-md border border-input bg-input/30 px-2 text-right text-[13px] tabular-nums outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
              />
            </label>
            <label className="flex items-baseline gap-1.5 text-xs text-muted-foreground">
              {translate('components.new.workspace.peer.duration', 'Time limit')}
              <input
                aria-label={translate('components.new.workspace.peer.duration', 'Time limit')}
                value={peer.durationMinutes}
                onChange={(event) => peer.setDurationMinutes(event.target.value)}
                inputMode="numeric"
                autoComplete="off"
                className="h-7 w-14 rounded-md border border-input bg-input/30 px-2 text-right text-[13px] tabular-nums outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
              />
              <span>{translate('components.new.workspace.peer.minutes', 'min')}</span>
            </label>
          </div>

          <p className="text-[12.5px] leading-relaxed" data-peer-trial-summary="">
            {counts
              ? peer.boardEnabled
                ? translate(
                    'components.new.workspace.peer.summaryTeam',
                    '{{value0}} peers · Board ON · {{value1}} Run · {{value2}} worktrees · Workers ≤ {{value3}} · {{value4}} controller(s)',
                    {
                      value0: String(counts.peers),
                      value1: String(counts.runs),
                      value2: String(counts.worktrees),
                      value3: String(counts.workerLimit),
                      value4: String(counts.controllers)
                    }
                  )
                : translate(
                    'components.new.workspace.peer.summaryIndependent',
                    '{{value0}} independent peers · Board OFF · {{value1}} Runs · {{value2}} worktrees · Workers ≤ {{value3}} · {{value4}} controller(s) at once',
                    {
                      value0: String(counts.peers),
                      value1: String(counts.runs),
                      value2: String(counts.worktrees),
                      value3: String(counts.workerLimit),
                      value4: String(counts.controllers)
                    }
                  )
              : translate(
                  'components.new.workspace.peer.summaryPending',
                  'The resolved trial appears here once the fields are valid.'
                )}
          </p>

          <dl className="grid grid-cols-1 gap-x-4 gap-y-0.5 text-[11.5px] text-muted-foreground sm:grid-cols-2">
            <div className="flex min-w-0 items-baseline gap-2">
              <dt className="shrink-0 whitespace-nowrap">
                {translate('components.new.workspace.peer.deadline', 'Absolute stop')}
              </dt>
              <dd className="min-w-0 truncate tabular-nums">
                {formatObservedAt(peer.profile.plan.limits.trialDeadlineAt)}
              </dd>
            </div>
            <div className="flex min-w-0 items-baseline gap-2">
              <dt className="shrink-0 whitespace-nowrap">
                {translate('components.new.workspace.peer.grants', 'Grants')}
              </dt>
              <dd className="min-w-0 truncate tabular-nums">
                {counts
                  ? counts.grants
                  : translate('components.new.workspace.peer.unknownValue', 'unknown')}
              </dd>
            </div>
            <div className="flex min-w-0 items-baseline gap-2">
              <dt className="shrink-0 whitespace-nowrap">
                {translate('components.new.workspace.peer.evaluator', 'Evaluator')}
              </dt>
              <dd className="min-w-0 truncate">
                {composition?.summary.evaluatorLabel ??
                  translate('components.new.workspace.peer.noEvaluator', 'none configured')}
              </dd>
            </div>
            <div className="flex min-w-0 items-baseline gap-2">
              <dt className="shrink-0 whitespace-nowrap">
                {translate('components.new.workspace.peer.authorization', 'Authorization')}
              </dt>
              <dd className="min-w-0 truncate tabular-nums">
                {translate(
                  'components.new.workspace.peer.authorizationRefs',
                  '{{value0}} pinned file(s)',
                  { value0: String(peer.profile.launch.authorization.refs.length) }
                )}
              </dd>
            </div>
          </dl>

          <details className="text-[11.5px] text-muted-foreground">
            <summary className="cursor-pointer">
              {translate('components.new.workspace.peer.refs', 'Pinned authorization files')}
            </summary>
            <ul className="mt-1 space-y-0.5 pl-4">
              {peer.profile.launch.authorization.refs.map((ref) => (
                <li key={ref.path} className="truncate" title={ref.path}>
                  {ref.path} · {ref.sha256.slice(0, 12)}…
                </li>
              ))}
            </ul>
            <p className="mt-1">
              {translate(
                'components.new.workspace.peer.refsHint',
                'The execution host re-reads each file and refuses the launch if its content no longer matches the pin.'
              )}
            </p>
          </details>

          {composition ? (
            <ul
              className="space-y-0.5 text-[11.5px] text-muted-foreground"
              data-peer-trial-notes=""
            >
              {composition.summary.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          ) : null}

          {peer.blockers.length > 0 ? (
            <ul
              className="list-disc space-y-0.5 pl-4 text-[11.5px] text-destructive"
              data-peer-trial-blockers=""
            >
              {peer.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          ) : null}

          {peer.launchResult && !peer.launchResult.ok ? (
            <div
              className="rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[12px] text-destructive"
              data-peer-launch-error=""
            >
              <p>{peer.launchResult.block.message}</p>
              {peer.launchResult.block.missing?.length ? (
                <p>
                  {translate(
                    'components.new.workspace.peer.missingCapabilities',
                    'Missing: {{value0}}',
                    {
                      value0: peer.launchResult.block.missing.join(', ')
                    }
                  )}
                </p>
              ) : null}
            </div>
          ) : null}

          {peer.confirming ? (
            <div
              className="space-y-2 rounded-md border border-primary/40 bg-primary/5 px-2 py-2"
              data-peer-launch-confirm=""
            >
              <p className="text-[12.5px] font-medium">
                {translate(
                  'components.new.workspace.peer.confirmTitle',
                  'Launch this trial on the execution host?'
                )}
              </p>
              <p className="text-[12px] text-muted-foreground">
                {translate(
                  'components.new.workspace.peer.confirmBody',
                  'This starts {{value0}} supervised process(es) with the profile above. Duplicate clicks reconcile to the same launch; a second population needs different choices.',
                  { value0: String(counts ? counts.runs + counts.controllers : 0) }
                )}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={peer.launching || blocked}
                  className="h-7 rounded-md bg-primary px-2.5 text-[12px] font-medium text-primary-foreground disabled:opacity-50"
                  onClick={() => void peer.launch()}
                  data-peer-launch-confirm-submit=""
                >
                  {peer.launching
                    ? translate('components.new.workspace.peer.launching', 'Launching…')
                    : translate('components.new.workspace.peer.confirmLaunch', 'Launch trial')}
                </button>
                <button
                  type="button"
                  className="h-7 rounded-md border border-border/60 px-2 text-[12px] hover:bg-muted/40"
                  onClick={peer.cancelConfirm}
                >
                  {translate('components.new.workspace.peer.confirmCancel', 'Cancel')}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
