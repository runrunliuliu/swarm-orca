// Step for AddRepoDialog (orca#763), split out so create-project state stays scoped.
import React, { useMemo, useState } from 'react'
import { ChevronDown, GitBranch, Loader2 } from 'lucide-react'
import { DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import {
  CreateProjectLocationField,
  CreateProjectParentBrowser
} from './CreateProjectLocationField'
import { translate } from '@/i18n/i18n'
import {
  formatCreateProjectParentSummary,
  joinCreateProjectPath,
  type GitAvailability
} from './create-project-defaults'

// ── UI helpers ───────────────────────────────────────────────────────

const CREATE_PROJECT_NAME_PLACEHOLDER = 'project-name'

type CreateStepProps = {
  createName: string
  createParent: string
  createError: string | null
  isCreating: boolean
  defaultParent?: string
  gitAvailability?: GitAvailability
  runtimeParentStatus?: 'idle' | 'checking' | 'failed'
  parentDefaultPending?: boolean
  manualParentEntry?: boolean
  runtimeEnvironmentId?: string | null
  sshTargetId?: string | null
  createTarget?: 'local' | 'forge'
  showForgeTarget?: boolean
  forgeEnabled?: boolean
  forgeAccount?: string | null
  createOwner?: string
  createPrivate?: boolean
  createAutoInit?: boolean
  createScaffold?: boolean
  onNameChange: (value: string) => void
  onParentChange: (value: string) => void
  onPickParent: () => void
  onCreate: () => void
  onCreateTargetChange?: (target: 'local' | 'forge') => void
  onCreateOwnerChange?: (value: string) => void
  onCreatePrivateChange?: (value: boolean) => void
  onCreateAutoInitChange?: (value: boolean) => void
  onCreateScaffoldChange?: (value: boolean) => void
  onOpenIntegrationsSettings?: () => void
}

export function CreateStep({
  createName,
  createParent,
  createError,
  isCreating,
  defaultParent = '',
  gitAvailability = 'unknown',
  runtimeParentStatus = 'idle',
  parentDefaultPending = false,
  manualParentEntry = false,
  runtimeEnvironmentId,
  sshTargetId,
  createTarget = 'local',
  showForgeTarget = false,
  forgeEnabled = false,
  forgeAccount = null,
  createOwner = '',
  createPrivate = false,
  createAutoInit = true,
  createScaffold = true,
  onNameChange,
  onParentChange,
  onPickParent,
  onCreate,
  onCreateTargetChange,
  onCreateOwnerChange,
  onCreatePrivateChange,
  onCreateAutoInitChange,
  onCreateScaffoldChange,
  onOpenIntegrationsSettings
}: CreateStepProps): React.JSX.Element {
  const [browsingParent, setBrowsingParent] = useState(false)
  // Why: SSH hosts need a typed remote path; hiding that field behind the
  // collapsed defaults makes the create flow look impossible.
  const [advancedOpen, setAdvancedOpen] = useState(manualParentEntry)

  // Why: SSH hosts report "unknown"; only a confirmed Git miss should block
  // Git-only creation.
  const canSubmit =
    createName.trim().length > 0 &&
    createParent.trim().length > 0 &&
    gitAvailability !== 'checking' &&
    gitAvailability !== 'unavailable' &&
    !parentDefaultPending &&
    !isCreating
  const missingLocationLabel = translate(
    'auto.components.sidebar.AddRepoCreateStep.3a13f6e88b',
    'location not selected'
  )
  const missingServerLocationLabel = translate(
    'auto.components.sidebar.AddRepoCreateStep.6ed14c0281',
    'host folder not selected'
  )
  const isRemoteHost = Boolean(runtimeEnvironmentId || sshTargetId)

  const summaryParent = useMemo(
    () =>
      formatCreateProjectParentSummary({
        parent: createParent,
        defaultParent,
        runtimeEnvironmentId,
        isRemoteHost,
        missingLocationLabel,
        missingServerLocationLabel
      }),
    [
      createParent,
      defaultParent,
      isRemoteHost,
      missingLocationLabel,
      missingServerLocationLabel,
      runtimeEnvironmentId
    ]
  )
  const targetPathPreview = useMemo(() => {
    const name = createName.trim() || CREATE_PROJECT_NAME_PLACEHOLDER
    return createParent.trim() ? joinCreateProjectPath(createParent, name) : ''
  }, [createName, createParent])
  const kindLabel = translate(
    'auto.components.sidebar.AddRepoCreateStep.11fd2a7db8',
    'Git repository'
  )
  const showGitFallback = gitAvailability === 'unavailable'
  const showGitChecking = gitAvailability === 'checking'
  const showRuntimeMissingParent =
    runtimeEnvironmentId && !createParent.trim() && runtimeParentStatus !== 'checking'

  if (browsingParent && (runtimeEnvironmentId || sshTargetId)) {
    return (
      <CreateProjectParentBrowser
        runtimeEnvironmentId={runtimeEnvironmentId}
        sshTargetId={sshTargetId}
        createParent={createParent}
        onParentChange={onParentChange}
        onClose={() => setBrowsingParent(false)}
      />
    )
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {translate(
            'auto.components.sidebar.AddRepoCreateStep.c7b9f94456',
            'Create a new project'
          )}
        </DialogTitle>
        <DialogDescription>
          {translate(
            'auto.components.sidebar.AddRepoCreateStep.b100311784',
            'Name it and Orca will create a real project with sensible defaults.'
          )}
        </DialogDescription>
      </DialogHeader>

      {/* Why: DialogContent is a CSS grid; grid items default to min-width:auto
        (= content size), so a long path inside the Location row would blow out
        the dialog width even with flex + truncate on the row itself. min-w-0
        here caps the grid track at the dialog's max-width. */}
      <div className="space-y-3.5 pt-1 min-w-0">
        {/* Name. Monospaced because it ends up as a directory name. */}
        <div className="space-y-1">
          <label
            htmlFor="create-project-name"
            className="text-[11px] font-medium text-muted-foreground block"
          >
            {translate('auto.components.sidebar.AddRepoCreateStep.a8149a3a5a', 'Name')}
          </label>
          <Input
            id="create-project-name"
            value={createName}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={translate(
              'auto.components.sidebar.AddRepoCreateStep.0ae45b8238',
              'my-project'
            )}
            className="h-11 text-sm font-mono"
            disabled={isCreating}
            autoFocus
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        {/* Create target. Forge is local-only and gated on a configured token. */}
        {showForgeTarget && (
          <div className="space-y-1">
            <span className="text-[11px] font-medium text-muted-foreground block">
              {translate('auto.components.sidebar.AddRepoCreateStep.forgeTarget', 'Target')}
            </span>
            <div className="flex gap-2" role="group" aria-label="Create target">
              <button
                type="button"
                onClick={() => onCreateTargetChange?.('local')}
                aria-pressed={createTarget === 'local'}
                disabled={isCreating}
                className={cn(
                  'inline-flex h-8 flex-1 items-center justify-center rounded-md border text-xs transition-colors',
                  createTarget === 'local'
                    ? 'border-primary bg-primary/10 font-medium'
                    : 'border-border hover:bg-accent/50'
                )}
              >
                {translate('auto.components.sidebar.AddRepoCreateStep.forgeTargetLocal', 'Local')}
              </button>
              <button
                type="button"
                onClick={() => onCreateTargetChange?.('forge')}
                aria-pressed={createTarget === 'forge'}
                disabled={isCreating || !forgeEnabled}
                className={cn(
                  'inline-flex h-8 flex-1 items-center justify-center rounded-md border text-xs transition-colors',
                  createTarget === 'forge'
                    ? 'border-primary bg-primary/10 font-medium'
                    : 'border-border hover:bg-accent/50',
                  !forgeEnabled && 'cursor-not-allowed opacity-50'
                )}
              >
                {translate(
                  'auto.components.sidebar.AddRepoCreateStep.forgeTargetForge',
                  'Forgejo / Gitea'
                )}
              </button>
            </div>
            {!forgeEnabled && (
              <p className="text-[11px] text-muted-foreground">
                {translate(
                  'auto.components.sidebar.AddRepoCreateStep.forgeNotConfigured',
                  'Connect Gitea to create repos on your forge.'
                )}{' '}
                {onOpenIntegrationsSettings && (
                  <button
                    type="button"
                    onClick={onOpenIntegrationsSettings}
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    {translate(
                      'auto.components.sidebar.AddRepoCreateStep.forgeSettingsLink',
                      'Settings → Integrations'
                    )}
                  </button>
                )}
              </p>
            )}
          </div>
        )}

        {showForgeTarget && createTarget === 'forge' && forgeEnabled && (
          <div className="space-y-2.5 rounded-md border border-border bg-muted/30 px-3 py-2.5">
            <div className="space-y-1">
              <label
                htmlFor="create-project-owner"
                className="text-[11px] font-medium text-muted-foreground block"
              >
                {translate('auto.components.sidebar.AddRepoCreateStep.forgeOwner', 'Owner')}
              </label>
              <Input
                id="create-project-owner"
                value={createOwner}
                onChange={(e) => onCreateOwnerChange?.(e.target.value)}
                placeholder={forgeAccount ?? 'your account'}
                className="h-9 text-sm font-mono"
                disabled={isCreating}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={createPrivate}
                onChange={(e) => onCreatePrivateChange?.(e.target.checked)}
                disabled={isCreating}
              />
              {translate(
                'auto.components.sidebar.AddRepoCreateStep.forgePrivate',
                'Private repository'
              )}
            </label>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={createAutoInit}
                onChange={(e) => onCreateAutoInitChange?.(e.target.checked)}
                disabled={isCreating}
              />
              {translate(
                'auto.components.sidebar.AddRepoCreateStep.forgeAutoInit',
                'Initialize with a README (recommended for worktrees)'
              )}
            </label>
          </div>
        )}

        {/* Scaffold files land untracked; SSH create has no scaffold path yet. */}
        {!sshTargetId && (
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={createScaffold}
              onChange={(e) => onCreateScaffoldChange?.(e.target.checked)}
              disabled={isCreating}
            />
            {translate(
              'auto.components.sidebar.AddRepoCreateStep.scaffoldAgentsMd',
              'Generate AGENTS.md scaffold (AGENTS.md + orca.yaml)'
            )}
          </label>
        )}

        {/* Summary card doubles as the disclosure for the uncommon settings, so the
          defaults and the controls to change them live in one place. */}
        <div className="min-w-0 rounded-md border border-border bg-muted/30">
          <button
            type="button"
            onClick={() => setAdvancedOpen((open) => !open)}
            aria-expanded={advancedOpen}
            className="flex w-full min-w-0 items-start gap-2.5 rounded-md px-3 py-2.5 text-left transition-colors cursor-pointer hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <span className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-background/60 text-muted-foreground">
              <GitBranch className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {translate(
                  'auto.components.sidebar.AddRepoCreateStep.685b5eefe1',
                  '{{kind}} in {{parent}}',
                  {
                    kind: kindLabel,
                    parent: summaryParent
                  }
                )}
              </p>
              {showGitChecking ? (
                <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />
                  {translate(
                    'auto.components.sidebar.AddRepoCreateStep.2a762f3b19',
                    'Checking Git on this host...'
                  )}
                </p>
              ) : showGitFallback ? (
                <p className="mt-0.5 text-[11px] text-destructive">
                  {translate(
                    'auto.components.sidebar.AddRepoCreateStep.fe1e616c5b',
                    'Git is required to create a project.'
                  )}
                </p>
              ) : showRuntimeMissingParent ? (
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {translate(
                    'auto.components.sidebar.AddRepoCreateStep.c234df77f7',
                    'Choose or enter a host parent folder before creating.'
                  )}
                </p>
              ) : targetPathPreview ? (
                <p
                  className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                  title={targetPathPreview}
                >
                  {targetPathPreview}
                </p>
              ) : null}
            </div>
            <ChevronDown
              className={cn(
                'size-4 shrink-0 self-center text-muted-foreground transition-transform',
                advancedOpen && 'rotate-180'
              )}
            />
          </button>

          {advancedOpen && (
            <div className="space-y-3 border-t border-border px-3 py-3">
              {/* The local picker returns client paths; runtime servers browse host paths via RPC. */}
              <CreateProjectLocationField
                createParent={createParent}
                isCreating={isCreating}
                manualParentEntry={manualParentEntry}
                runtimeEnvironmentId={runtimeEnvironmentId}
                sshTargetId={sshTargetId}
                onParentChange={onParentChange}
                onPickParent={onPickParent}
                onBrowseServer={() => setBrowsingParent(true)}
              />

              {targetPathPreview && (
                <p className="min-w-0 break-all rounded-md border border-border bg-background/40 px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
                  {targetPathPreview}
                </p>
              )}
            </div>
          )}
        </div>

        {createError && (
          <p className="text-[11px] text-destructive" role="alert">
            {createError}
          </p>
        )}

        <Button onClick={onCreate} disabled={!canSubmit} size="lg" className="w-full">
          {isCreating
            ? translate('auto.components.sidebar.AddRepoCreateStep.85085d74d2', 'Creating…')
            : translate('auto.components.sidebar.AddRepoCreateStep.45b7c26034', 'Create project')}
        </Button>
      </div>
    </>
  )
}
