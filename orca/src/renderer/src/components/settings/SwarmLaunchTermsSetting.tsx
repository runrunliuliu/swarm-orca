import type React from 'react'
import { Label } from '../ui/label'
import { Textarea } from '../ui/textarea'
import { useDebouncedSettingsTextDraft } from './use-debounced-settings-text-draft'
import {
  getSwarmLaunchTermsDescription,
  getSwarmLaunchTermsPlaceholder,
  getSwarmLaunchTermsTitle
} from './swarm-launch-terms-copy'

type SwarmLaunchTermsSettingProps = {
  value: string
  onChange: (value: string) => void
}

/**
 * The one multi-line setting behind a Swarm Coordinator launch. It is deliberately free text:
 * each user states their own budget, writable roots and merge/deploy permission, and Orca ships
 * no default for any of them. An empty value is today's behaviour — the brief asks first.
 */
export function SwarmLaunchTermsSetting({
  value,
  onChange
}: SwarmLaunchTermsSettingProps): React.JSX.Element {
  const draft = useDebouncedSettingsTextDraft({ value, commit: onChange })
  const title = getSwarmLaunchTermsTitle()

  return (
    <div className="space-y-2 py-3">
      <div className="space-y-1">
        <Label htmlFor="swarm-launch-terms">{title}</Label>
        <p className="select-text text-xs text-muted-foreground">
          {getSwarmLaunchTermsDescription()}
        </p>
      </div>
      <Textarea
        id="swarm-launch-terms"
        aria-label={title}
        value={draft.value}
        onChange={(event) => draft.onChange(event.target.value)}
        onBlur={draft.onBlur}
        placeholder={getSwarmLaunchTermsPlaceholder()}
        spellCheck={false}
        rows={4}
      />
    </div>
  )
}
