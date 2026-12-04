import React from 'react'
import type { PeerComposeHook } from '@/hooks/use-peer-compose'
import { translate } from '@/i18n/i18n'

/**
 * What the execution host reports about *itself* (issue #185).
 *
 * The panel is shared by two states on purpose. When the hook says the host cannot compose, this is
 * the whole screen; when the host answered with a usable policy but still reported a gap, the same
 * panel is shown above the form, because Review is not where a host fact gets fixed.
 *
 * Each gap keeps its `code` and `field`: "this host has no policy" and "the policy file is not JSON"
 * are different repairs, and a field path is what tells a human which entry of the document to open.
 * These are never `reviewGaps` — a review gap answers a draft that was already submitted, and
 * folding the two together was how a host problem read as "fill in the rest of the form".
 */
export function NewWorkspaceComposerPeerHostGapPanel({
  peer,
  loading
}: {
  peer: PeerComposeHook
  /** Reading the host is not a verdict yet; the copy says so instead of naming a gap. */
  loading: boolean
}): React.JSX.Element {
  const gaps = peer.gaps
  return (
    <div
      className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5"
      data-peer-host-gap
    >
      <p className="text-[12px] font-medium text-destructive">
        {loading
          ? translate('components.new.workspace.peer.loading', 'Reading host configuration…')
          : translate(
              'components.new.workspace.peer.hostGapTitle',
              "This execution host's Peer compose configuration is not usable:"
            )}
      </p>
      {!loading && gaps.length === 0 ? (
        <p className="text-[12px] text-destructive" data-peer-host-gap-empty>
          {translate(
            'components.new.workspace.peer.unavailable',
            'This execution host cannot compose a Peer launch.'
          )}
        </p>
      ) : null}
      {gaps.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-destructive">
          {gaps.map((gap) => (
            <li key={`${gap.code}:${gap.field ?? gap.message}`} data-peer-host-gap-item>
              <span className="font-medium">{gap.code}</span>
              {gap.field ? <span className="font-mono"> · {gap.field}</span> : null}
              {': '}
              {gap.message}
            </li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        className="h-6 rounded-md border border-border/60 px-1.5 text-[11.5px] hover:bg-muted/40"
        onClick={peer.reloadProfile}
      >
        {translate('components.new.workspace.peer.reload', 'Check again')}
      </button>
    </div>
  )
}
