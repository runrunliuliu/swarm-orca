import type React from 'react'
import { useId, useState } from 'react'
import { Button } from '../ui/button'
import { Label } from '../ui/label'
import { Textarea } from '../ui/textarea'
import { translate } from '@/i18n/i18n'
import { parsePeerLaunchProfile } from '../../../../shared/peer-trial-launch-profile'

/**
 * Where the operator puts the `peer-trial-launch-profile-v1` document (reference:
 * `peer-launch-ui.md`).
 *
 * Why the document and not a path: reading an arbitrary host file is not an authorized renderer
 * capability (`fs:readFile` only reaches registered roots) and a paired runtime has no such read at
 * all, so a path field would either fail outside a workspace or need new native authority this UI
 * issue may not add. The document is data; every path inside it is still validated on the execution
 * host by the bridge, which is the authority.
 *
 * An empty value is the honest default: the composer then blocks with `profile_not_configured`
 * rather than launching against a guess. Nothing here is a permission — the profile is the approval.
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

  if (value !== lastSaved) {
    setLastSaved(value)
    setDraft(value)
  }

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
    <div className="space-y-1.5">
      <Label htmlFor={inputId}>
        {translate('components.settings.peerLaunchProfile.title', 'Peer trial launch profile')}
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
          'The Peer composer reads this document and shows the resolved trial before anything starts. It carries the task, the baseline SHAs, the approved grants, the budget, the absolute deadline and the pinned authorization files; the population size, Board choice, max_workers and time limit are the only values picked per launch.'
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
