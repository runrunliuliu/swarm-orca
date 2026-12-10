import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { PeerLocalSetup } from './PeerLocalSetup'
import { ChevronDown } from 'lucide-react'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import { Label } from '../ui/label'
import { Textarea } from '../ui/textarea'
import { cn } from '@/lib/utils'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { getActiveRuntimeTarget } from '@/runtime/runtime-client-target'
import {
  loadPeerComposeOptions,
  runtimeTargetKey,
  savePeerComposeDraft,
  setPeerComposeDraftHandoff
} from '@/lib/peer-compose-client'
import { draftFromLegacyLaunchProfile } from '@/lib/peer-compose-legacy-import'
import type { PeerComposeGap, PeerComposeOptionsResult } from '../../../../shared/peer-compose'
import { parsePeerLaunchProfile } from '../../../../shared/peer-trial-launch-profile'
import { matchesPeerLegacyImportSearch } from './peer-swarm-search'

/**
 * Settings → Peer Swarm (issue #168 design §6 screen C, split out as its own entry in issue #209).
 *
 * Two halves, and the split is the point:
 *
 * - **Host configuration is read-only and always shown.** Repos, workspace roots, scaffold commits,
 *   the archive root, the scheduler pins and the approved grants come from the execution host's
 *   policy file. Showing them is useful ("why is this host blocked?"); editing them from a desktop
 *   would let a paired client install an approval, so there is no field for them. A missing or
 *   unreadable policy stays visible instead of hiding behind a disclosure, because that gap is what
 *   blocks a launch.
 * - **The legacy profile document is an import source, not the launch document, so it is collapsed
 *   by default.** New trials start from New Workspace → Peer Swarm; this document only exists so an
 *   operator can bring one old trial across. Its absolute paths are not promoted into host policy.
 */
export function PeerSwarmSetting({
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
  const openModal = useAppStore((state) => state.openModal)
  // Why memoized: `getActiveRuntimeTarget` builds a fresh object. Without this, `checkHost` would
  // change identity every render and its effect would loop, re-reading the host forever.
  const target = useMemo(() => getActiveRuntimeTarget(settings), [settings])
  // Why a ref as well as the memo: an import can finish after the user switched hosts, and the
  // handoff must then be dropped rather than point at the previous host's database.
  const targetRef = useRef(target)
  targetRef.current = target
  const [host, setHost] = useState<PeerComposeOptionsResult | null>(null)
  const [hostGap, setHostGap] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [importMessage, setImportMessage] = useState<string | null>(null)
  const [importGaps, setImportGaps] = useState<PeerComposeGap[]>([])
  const [importNotes, setImportNotes] = useState<string[]>([])
  // Why an effect on the live query instead of a mount-time snapshot: this section stays mounted
  // while the user types, so a snapshot would miss the hit that lands on the document and leave the
  // only matching row inside a closed disclosure. It only ever opens: a query change never closes a
  // disclosure the user opened by hand.
  const searchQuery = useAppStore((state) => state.settingsSearchQuery)
  const [legacyOpen, setLegacyOpen] = useState(false)
  useEffect(() => {
    if (matchesPeerLegacyImportSearch(searchQuery)) {
      setLegacyOpen(true)
    }
  }, [searchQuery])

  // A generation guard, because "check again" can race a slow first answer: a stale host summary
  // must not replace a newer one the user just asked for.
  const hostGeneration = useRef(0)
  const checkHost = useCallback(async (): Promise<void> => {
    const generation = hostGeneration.current + 1
    hostGeneration.current = generation
    const result = await loadPeerComposeOptions({ target })
    if (hostGeneration.current !== generation) {
      return
    }
    if (result.state === 'loaded') {
      setHost(result.options)
      setHostGap(result.gaps[0]?.message ?? null)
      return
    }
    setHost(null)
    setHostGap(result.gaps[0]?.message ?? null)
  }, [target])

  useEffect(() => {
    void checkHost()
  }, [checkHost])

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

  const parsedProfile = parsed?.ok ? parsed.profile : null
  const hostPolicy = host?.policy ?? null

  const importLegacy = async (): Promise<void> => {
    if (!parsedProfile || !hostPolicy || !openModal) {
      return
    }
    setImporting(true)
    setImportMessage(null)
    setImportGaps([])
    setImportNotes([])
    try {
      const result = draftFromLegacyLaunchProfile({ profile: parsedProfile, policy: hostPolicy })
      setImportNotes(result.notes)
      if (!result.ok) {
        setImportGaps(result.gaps)
        return
      }
      const saved = await savePeerComposeDraft({
        target,
        draftId: null,
        expectedRevision: null,
        draft: result.draft
      })
      if (runtimeTargetKey(targetRef.current) !== runtimeTargetKey(target)) {
        // The import belongs to the host that was selected when it started. Do not hand the user a
        // pointer into another host's draft table, and do not pretend it opened.
        setImportMessage(
          translate(
            'components.settings.peerLaunchProfile.importHostChanged',
            "Imported as draft {{draftId}} on the host that was selected then (revision {{revision}}). The execution host changed, so it was not opened here; switch back to find it in that host's saved drafts.",
            { draftId: saved.draft.draftId, revision: saved.draft.revision }
          )
        )
        return
      }
      // Hand the draft to the composer on this same host: writing a row nobody can reopen would
      // not be an import. The composer reads it back through `peerDraftRead`, so what it shows is
      // the host's copy, not this screen's.
      setPeerComposeDraftHandoff({
        target,
        draftId: saved.draft.draftId,
        revision: saved.draft.revision
      })
      setImportMessage(
        translate(
          'components.settings.peerLaunchProfile.imported',
          'Imported as draft {{draftId}} (revision {{revision}}); the composer was opened on it. Review it before anything can start.',
          { draftId: saved.draft.draftId, revision: saved.draft.revision }
        )
      )
      // Why the launch mode is passed: opening the plain composer leaves it on single-agent, where
      // the imported draft is not visible at all — that would make the handoff unreachable.
      openModal('new-workspace-composer', { initialLaunchMode: 'peer' })
    } catch (error) {
      // A failed import is visible; an old document never becomes a hidden automatic launch.
      setImportGaps([
        {
          code: 'compose_failed',
          field: 'import',
          message:
            error instanceof Error
              ? `The draft could not be saved on this host: ${error.message}`
              : 'The draft could not be saved on this host.'
        }
      ])
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="space-y-3">
      <div
        className="space-y-1 rounded-md border border-border/60 px-2 py-1.5"
        data-peer-host-policy
      >
        <p className="text-xs font-medium">
          {translate('peerLocalSetup.title', 'Execution host configuration')}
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
        {target.kind === 'local' &&
        (host?.policy?.policyId === 'orca-local-peer' ||
          host?.gaps.some((gap) => gap.code === 'policy_unconfigured')) ? (
          <PeerLocalSetup onSaved={() => void checkHost()} />
        ) : (
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'components.settings.peerLaunchProfile.hostHint',
              'Deployment owns this file; it is shown here so a blocked task can name what is missing. A task cannot supply it.'
            )}
          </p>
        )}
        <Button type="button" size="sm" variant="outline" onClick={() => void checkHost()}>
          {translate('components.settings.peerLaunchProfile.hostRecheck', 'Check again')}
        </Button>
      </div>

      <Collapsible open={legacyOpen} onOpenChange={setLegacyOpen}>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="xs">
            {translate(
              'components.settings.peerLaunchProfile.legacyDisclosure',
              'Import an old Peer trial document'
            )}
            <ChevronDown
              className={cn('size-3.5 transition-transform', legacyOpen && 'rotate-180')}
            />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-2 space-y-3 rounded-md border border-border/60 bg-muted/20 px-3 py-3">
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

            <div className="space-y-1" data-peer-legacy-import>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!parsedProfile || !hostPolicy || importing}
                onClick={() => void importLegacy()}
              >
                {translate(
                  'components.settings.peerLaunchProfile.import',
                  'Import as a task draft'
                )}
              </Button>
              {!hostPolicy ? (
                <p className="text-[11px] text-muted-foreground">
                  {translate(
                    'components.settings.peerLaunchProfile.importNeedsHost',
                    'An import needs a readable host policy: the draft can only name a repo and preset the host approves.'
                  )}
                </p>
              ) : null}
              {importMessage ? (
                <p className="text-[11.5px] text-muted-foreground" data-peer-import-message>
                  {importMessage}
                </p>
              ) : null}
              {importGaps.length > 0 ? (
                <ul
                  className="list-disc space-y-0.5 pl-4 text-[11.5px] text-destructive"
                  data-peer-import-gaps
                >
                  {importGaps.map((gap) => (
                    <li key={`${gap.code}:${gap.field ?? gap.message}`}>
                      <span className="font-medium">{gap.code}</span>: {gap.message}
                    </li>
                  ))}
                </ul>
              ) : null}
              {importNotes.length > 0 ? (
                <ul
                  className="list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground"
                  data-peer-import-notes
                >
                  {importNotes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
