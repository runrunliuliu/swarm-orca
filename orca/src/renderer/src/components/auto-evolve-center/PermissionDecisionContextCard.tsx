import { Terminal } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { useWorktreeById } from '@/store/selectors'
import type {
  AutoEvolveDecision,
  AutoEvolveItem
} from '../../../../shared/auto-evolve-center-types'
import { openPermissionDecisionTerminal } from './auto-evolve-navigation'

/** Blocking-scene context and terminal deep-link card for `permission` decisions. */
export function PermissionDecisionContextCard({
  decision,
  primaryItem,
  onOpenTerminal
}: {
  decision: AutoEvolveDecision
  primaryItem: AutoEvolveItem | null
  onOpenTerminal?: () => void
}): React.JSX.Element {
  const context = decision.context
  const worktreeId = context?.worktreeId?.trim() || null
  const terminalHandle = context?.terminalHandle?.trim() || null
  const worktree = useWorktreeById(worktreeId)
  const canOpenTerminal = Boolean(worktreeId && worktree)
  const agentStatusText =
    typeof context?.agentStatus?.status === 'string' && context.agentStatus.status.trim() !== ''
      ? context.agentStatus.status.trim()
      : null

  const hasBadges = Boolean(primaryItem?.agent || primaryItem?.modelId || primaryItem?.poolId)
  const worktreeLabel = worktree
    ? worktree.displayName || worktree.branch || worktree.id
    : worktreeId

  const handleOpenTerminal = (): void => {
    if (!worktreeId) {
      return
    }
    if (openPermissionDecisionTerminal(worktreeId, terminalHandle)) {
      onOpenTerminal?.()
    }
  }

  return (
    <section className="flex flex-col gap-2" data-testid="permission-decision-context">
      <h4 className="text-xs font-semibold text-foreground">
        {translate('auto.components.auto-evolve-center.permission.contextTitle', 'Blocking scene')}
      </h4>
      <div className="flex flex-col gap-2.5 rounded-md border border-border bg-muted/30 px-3.5 py-3 text-xs">
        {hasBadges ? (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="permission-context-badges">
            {primaryItem?.agent ? <Badge variant="secondary">{primaryItem.agent}</Badge> : null}
            {primaryItem?.modelId ? (
              <Badge variant="outline">
                <span className="font-mono">{primaryItem.modelId}</span>
              </Badge>
            ) : null}
            {primaryItem?.poolId ? (
              <Badge variant="outline">
                <span className="font-mono">{primaryItem.poolId}</span>
              </Badge>
            ) : null}
          </div>
        ) : null}

        <dl className="flex flex-col gap-1.5">
          {primaryItem ? (
            <div className="flex gap-2">
              <dt className="w-16 flex-none text-muted-foreground">
                {translate('auto.components.auto-evolve-center.permission.taskLabel', 'Task')}
              </dt>
              <dd className="min-w-0">
                {primaryItem.issue ? (
                  primaryItem.issueUrl ? (
                    <a
                      href={primaryItem.issueUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="mr-1.5 font-mono text-foreground underline underline-offset-2"
                    >
                      #{primaryItem.issue}
                    </a>
                  ) : (
                    <span className="mr-1.5 font-mono text-foreground">#{primaryItem.issue}</span>
                  )
                ) : null}
                <span>{primaryItem.title}</span>
              </dd>
            </div>
          ) : null}

          {worktreeLabel ? (
            <div className="flex gap-2">
              <dt className="w-16 flex-none text-muted-foreground">
                {translate(
                  'auto.components.auto-evolve-center.permission.workspaceLabel',
                  'Workspace'
                )}
              </dt>
              <dd className="min-w-0 truncate font-mono text-foreground/90">{worktreeLabel}</dd>
            </div>
          ) : null}

          {terminalHandle ? (
            <div className="flex items-center gap-2">
              <dt className="w-16 flex-none text-muted-foreground">
                {translate(
                  'auto.components.auto-evolve-center.permission.terminalLabel',
                  'Terminal'
                )}
              </dt>
              <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
                <code
                  data-testid="permission-terminal-handle"
                  className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                >
                  {terminalHandle}
                </code>
                {agentStatusText ? (
                  <span className="text-[11px] text-muted-foreground">{agentStatusText}</span>
                ) : null}
              </dd>
            </div>
          ) : null}
        </dl>

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            size="sm"
            disabled={!canOpenTerminal}
            onClick={handleOpenTerminal}
            data-testid="permission-open-terminal"
          >
            <Terminal className="size-3.5" aria-hidden />
            {translate(
              'auto.components.auto-evolve-center.permission.openTerminal',
              'Open workspace terminal'
            )}
          </Button>
          {!canOpenTerminal ? (
            <span className="text-[11px] text-muted-foreground">
              {translate(
                'auto.components.auto-evolve-center.permission.workspaceUnavailable',
                'Workspace is not available on this host.'
              )}
            </span>
          ) : null}
        </div>
      </div>
    </section>
  )
}
