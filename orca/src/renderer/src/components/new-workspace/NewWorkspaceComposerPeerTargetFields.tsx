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
  const scaffolds = peer.scaffolds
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
      {/*
        Issue #190: the starting commit is the host's prepared (cleaned) candidate, never a commit
        discovered by scanning the repo. The three states follow the same rule as the repo field:
        nothing to pick is stated in words, one candidate is shown as the value it already is, and
        only several candidates become a select. The default candidate is preselected, matching the
        host's own rule for a draft that names no id.
      */}
      {scaffolds.length === 0 ? (
        <div className="space-y-1" data-peer-no-scaffolds>
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.scaffold', 'Scaffold')}
          </span>
          <p className="text-[11.5px] text-muted-foreground">
            {translate(
              'components.new.workspace.peer.noScaffolds',
              "This host's policy registers no approved starting commit for this repo, so there is nothing clean to start from. Compose will not fall back to the base commit or to a commit found in the checkout: add a prepared scaffold to the host policy, then check again."
            )}
          </p>
        </div>
      ) : scaffolds.length === 1 ? (
        <div className="space-y-1" data-peer-single-scaffold>
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.scaffold', 'Scaffold')}
          </span>
          <p className="h-7 rounded-md border border-border/60 px-1.5 text-[12px] leading-7">
            <span className="font-mono">{scaffolds[0]?.sha.slice(0, 12)}</span>
            <span className="ml-1.5 text-[11px] text-muted-foreground">
              {scaffolds[0]?.label}
            </span>
          </p>
          <span className="block text-[11px] text-muted-foreground">
            {translate(
              'components.new.workspace.peer.onlyApprovedScaffold',
              'This repo registers exactly one prepared starting commit, so there is nothing to pick here.'
            )}
          </span>
        </div>
      ) : (
        <label className="space-y-1" data-peer-scaffold-select>
          <span className="text-xs text-muted-foreground">
            {translate('components.new.workspace.peer.scaffold', 'Scaffold')}
          </span>
          <select
            aria-label={translate('components.new.workspace.peer.scaffold', 'Scaffold')}
            value={peer.scaffoldId}
            onChange={(event) => peer.setScaffoldId(event.target.value)}
            className="h-7 w-full rounded-md border border-border/60 bg-transparent px-1.5 text-[12px]"
          >
            {scaffolds.map((scaffold) => (
              <option key={scaffold.scaffoldId} value={scaffold.scaffoldId}>
                {`${scaffold.label} · ${scaffold.sha.slice(0, 12)}${
                  scaffold.sourceBaseSha ? ` · from ${scaffold.sourceBaseSha.slice(0, 12)}` : ''
                }`}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  )
}
