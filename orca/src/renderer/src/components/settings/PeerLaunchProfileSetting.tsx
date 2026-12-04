import type React from 'react'
import { useEffect, useId, useState } from 'react'
import { Button } from '../ui/button'
import { Label } from '../ui/label'
import { Textarea } from '../ui/textarea'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { getActiveRuntimeTarget } from '@/runtime/runtime-client-target'
import { loadPeerComposeOptions } from '@/lib/peer-compose-client'
import type { PeerComposeOptionsResult } from '../../../../shared/peer-compose'
import { parsePeerLaunchProfile } from '../../../../shared/peer-trial-launch-profile'

/**
 * Settings → Orchestration → Peer (issue #168, design §6 screen C).
 *
 * Two halves, and the split is the point:
 *
 * - **Host configuration is read-only here.** Repos, workspace roots, scaffold commits, the archive
 *   root, the scheduler pins and the approved grants come from the execution host's policy file.
 *   Showing them is useful ("why is this host blocked?"); editing them from a desktop would let a
 *   paired client install an approval, so there is no field for them.
 * - **The legacy profile document is an import source, not the launch document.** It is kept so an
 *   operator can bring one old trial across; its absolute paths are not promoted into host policy,
 *   and a new task no longer requires it. The hint says so instead of describing it as the way Peer
 *   launches work.
 */
export function PeerLaunchProfileSetting({
  value,
  onSave
}: {
  value: string
  onSave: (next: string) => void
}): React.JSX.Element {
  const inputId = useId()
  const [draft, setDraft] = useState(value)
  const [lastSaved, setLastSaved] = useState(value)
  const settings = useAppStore((state) => state.settings)
  const target = getActiveRuntimeTarget(settings)
  const [host, setHost] = useState<PeerComposeOptionsResult | null>(null)
  const [hostGap, setHostGap] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void loadPeerComposeOptions({ target }).then((result) => {
      if (cancelled) {
        return
      }
      if (result.state === 'loaded') {
        setHost(result.options)
        setHostGap(result.gaps[0]?.message ?? null)
        return
      }
      setHost(null)
      setHostGap(result.gaps[0]?.message ?? null)
    })
    return () => {
      cancelled = true
    }
  }, [target])

  if (value !== lastSaved) {
    setLastSaved(value)
    setDraft(value)
  }

  const hostSummary = host?.policy
    ? translate(
        'components.settings.peerLaunchProfile.hostCounts',
        '{{repos}} repo(s), {{presets}} preset(s), {{grants}} approved grant(s); scheduler handoff {{handoff}}.',
        {
          repos: host.policy.repos.length,
          presets: host.policy.presets.length,
          grants: host.policy.approvedGrants.length,
          handoff: host.capabilities.schedulerHandoff
            ? translate(
                'components.settings.peerLaunchProfile.handoffOk',
                'verified (inputSchema 2)'
              )
            : translate('components.settings.peerLaunchProfile.handoffMissing', 'unsupported')
        }
      )
    : null
  const parsed = draft.trim().length === 0 ? null : parsePeerLaunchProfile(safeParse(draft))
  const dirty = draft !== value
  const status = !draft.trim()
    ? translate('components.settings.peerLaunchProfile.empty', 'No profile saved.')
    : parsed?.ok
      ? translate('components.settings.peerLaunchProfile.valid', 'Reads as {{value0}}.', {
          value0: parsed.profile.profileId
        })
      : translate(
          'components.settings.peerLaunchProfile.invalid',
          'Not a usable peer-trial-launch-profile-v1 document.'
        )

  return (
    <div className="space-y-3">
      <div className="space-y-1 rounded-md border border-border/60 px-2 py-1.5" data-peer-host-policy>
        <p className="text-xs font-medium">
          {translate(
            'components.settings.peerLaunchProfile.hostTitle',
            'Execution host configuration (read-only)'
          )}
        </p>
        {host?.policy ? (
          <>
            <p className="text-[11.5px] text-muted-foreground">
              {translate('components.settings.peerLaunchProfile.hostPolicy', 'Policy')}:{' '}
              {host.policy.policyId} ·{' '}
              {translate('components.settings.peerLaunchProfile.hostArchive', 'Archive root')}:{' '}
              <span className="break-all font-mono">{host.policy.archiveRoot}</span>
            </p>
            <p className="text-[11.5px] text-muted-foreground">{hostSummary}</p>
          </>
        ) : (
          <p className="text-[11.5px] text-destructive" data-peer-host-gap>
            {hostGap ??
              translate(
                'components.settings.peerLaunchProfile.hostMissing',
                'This execution host has no Peer compose policy.'
              )}
          </p>
        )}
        <p className="text-[11px] text-muted-foreground">
          {translate(
            'components.settings.peerLaunchProfile.hostHint',
            'Deployment owns this file; it is shown here so a blocked task can name what is missing. A task cannot supply it.'
          )}
        </p>
      </div>

      <Label htmlFor={inputId}>
        {translate(
          'components.settings.peerLaunchProfile.title',
          'Legacy Peer launch profile (import only)'
        )}
      </Label>
      <Textarea
        id={inputId}
        value={draft}
        spellCheck={false}
        rows={8}
        variant="code"
        placeholder={translate(
          'components.settings.peerLaunchProfile.placeholder',
          '{"schemaVersion":1,"profileId":"…","plan":{…},"peers":{…},"launch":{…}}'
        )}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!dirty || (parsed !== null && !parsed.ok)}
          onClick={() => onSave(draft)}
        >
          {translate('components.settings.peerLaunchProfile.save', 'Save profile')}
        </Button>
        <span className="text-xs text-muted-foreground">{status}</span>
        {parsed && !parsed.ok ? (
          <ul className="w-full list-disc space-y-0.5 pl-4 text-xs text-destructive">
            {parsed.issues.slice(0, 6).map((issue) => (
              <li key={`${issue.field}:${issue.message}`}>
                <span className="font-medium">{issue.field}</span>: {issue.message}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        {translate(
          'components.settings.peerLaunchProfile.description',
          'This document is kept only so an old trial can be imported explicitly and re-reviewed. New tasks do not need it: the execution host resolves the repo, base commit, scaffold, grant, archive root and directories. Absolute paths in an old document are not promoted into host configuration.'
        )}
      </p>
    </div>
  )
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}
