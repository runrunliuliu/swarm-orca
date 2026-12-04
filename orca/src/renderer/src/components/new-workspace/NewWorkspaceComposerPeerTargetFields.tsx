import React from 'react'
import type { PeerComposeHook } from '@/hooks/use-peer-compose'
import { translate } from '@/i18n/i18n'

/**
 * The two fields the host's policy decides (issue #185), including their empty and single states.
 *
 * A list with nothing in it is stated in words, not rendered as a select with no options: an empty
 * control looks like a field that merely needs a click. A list with exactly one entry is not a
 * choice either, so it is shown as the value it already is — the draft names that entry anyway, and
 * a one-option select invites a human to "pick" the only answer the host has.
 *
 * Lifted out of the section so that file keeps its size budget; the rules are the same ones the
 * section states about the form.
 */
export function NewWorkspaceComposerPeerTargetFields({
  peer
}: {
  peer: PeerComposeHook
}): React.JSX.Element {
  const presetMissing = peer.presets.length === 0
  const repoOptions = peer.options?.policy?.repos ?? []
  return (
    <>
      {presetMissing ? (
        <div className="space-y-1" data-peer-no-presets>
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.preset', 'Preset')}
          </span>
          <p className="text-[11.5px] text-muted-foreground">
            {translate(
              'components.new.workspace.peer.noPresets',
              "This host's policy approves no presets, so there is no approved population to launch under. Add a preset to the host policy, then check again."
            )}
          </p>
        </div>
      ) : (
        <label className="space-y-1">
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.preset', 'Preset')}
          </span>
          <select
            aria-label={translate('components.new.workspace.peer.preset', 'Preset')}
            value={peer.presetId}
            onChange={(event) => peer.setPresetId(event.target.value)}
            className="h-7 w-full rounded-md border border-border/60 bg-transparent px-1.5 text-[12px]"
          >
            {peer.presets.map((preset) => (
              <option key={preset.presetId} value={preset.presetId}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {repoOptions.length === 0 ? (
        <div className="space-y-1" data-peer-no-repos>
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.repo', 'Approved repo')}
          </span>
          <p className="text-[11.5px] text-muted-foreground">
            {translate(
              'components.new.workspace.peer.noRepos',
              "This host's policy approves no repositories, so a draft has no repo to name. Add one to the host policy, then check again."
            )}
          </p>
        </div>
      ) : repoOptions.length === 1 ? (
        // One approved repo is not a choice: a single-option select asks a human to confirm the only
        // answer the host has. The id shown is the host's, the same value a fresh draft carries; a
        // saved draft that still names another repo is refused by review as `repo_not_allowed`,
        // exactly as it was when the select had no matching option.
        <div className="space-y-1" data-peer-single-repo>
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.repo', 'Approved repo')}
          </span>
          <p className="h-7 rounded-md border border-border/60 px-1.5 font-mono text-[12px] leading-7">
            {repoOptions[0]?.repoId}
          </p>
          <span className="block text-[11px] text-muted-foreground">
            {translate(
              'components.new.workspace.peer.onlyApprovedRepo',
              'This host approves exactly one repo, so there is nothing to pick here.'
            )}
          </span>
        </div>
      ) : (
        <label className="space-y-1">
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.repo', 'Approved repo')}
          </span>
          <select
            aria-label={translate('components.new.workspace.peer.repo', 'Approved repo')}
            value={peer.repoId}
            onChange={(event) => peer.setRepoId(event.target.value)}
            className="h-7 w-full rounded-md border border-border/60 bg-transparent px-1.5 text-[12px]"
          >
            {repoOptions.map((repo) => (
              <option key={repo.repoId} value={repo.repoId}>
                {repo.repoId}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  )
}
