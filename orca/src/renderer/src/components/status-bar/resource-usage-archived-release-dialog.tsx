import React, { type Dispatch, type SetStateAction } from 'react'
import { LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { translate } from '@/i18n/i18n'
import type { ArchivedSessionRelease } from './resource-usage-archived-sessions'
import { formatMemory } from './resource-usage-metrics'

/**
 * Confirmation for releasing the sessions archived workspaces still hold (#208).
 *
 * Why it exists at all: the action stops processes, and the panel already shows who holds them, so
 * the operator confirms the exact set — count, workspaces and the memory it frees. The copy says
 * what survives (terminal tabs, layouts, scrollback) because that is what distinguishes this from
 * killing, and it says the browser tabs close because the shared sleep flow tears those down first
 * — a confirmation that only mentioned terminals would hide that.
 */
export function renderResourceUsageArchivedReleaseDialog({
  releaseConfirm,
  setReleaseConfirm,
  releasing,
  runReleaseConfirmed
}: {
  releaseConfirm: ArchivedSessionRelease | null
  setReleaseConfirm: Dispatch<SetStateAction<ArchivedSessionRelease | null>>
  releasing: boolean
  runReleaseConfirmed: () => Promise<void>
}): React.JSX.Element {
  return (
    <Dialog
      open={releaseConfirm !== null}
      onOpenChange={(next) => {
        if (next || releasing) {
          return
        }
        setReleaseConfirm(null)
      }}
    >
      <DialogContent
        className="max-w-md"
        showCloseButton={!releasing}
        onPointerDownOutside={(e) => {
          if (releasing) {
            e.preventDefault()
          }
        }}
        onEscapeKeyDown={(e) => {
          if (releasing) {
            e.preventDefault()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="text-sm">
            {translate(
              'components.status.bar.resource-manager.releaseTitle',
              'Release archived workspace sessions?'
            )}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {translate(
              'components.status.bar.resource-manager.releaseDescription',
              '{{sessionCount}} session(s) in {{workspaceCount}} workspace(s) will stop. Browser tabs in these workspaces close too. Terminal tabs, layouts and scrollback are kept, so each workspace can still be woken with its layout.',
              {
                sessionCount: String(releaseConfirm?.sessionCount ?? 0),
                workspaceCount: String(releaseConfirm?.worktreeIds.length ?? 0)
              }
            )}
          </DialogDescription>
          {/* Why conditional: an SSH-only set has no local sample, and "0 B" would read as a measurement. */}
          {releaseConfirm?.memory != null && (
            <p className="text-xs text-muted-foreground">
              {translate(
                'components.status.bar.resource-manager.releaseMemory',
                'Measured memory they hold: {{memory}}',
                { memory: formatMemory(releaseConfirm.memory) }
              )}
            </p>
          )}
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setReleaseConfirm(null)} disabled={releasing}>
            {translate('components.status.bar.resource-manager.cancel', 'Cancel')}
          </Button>
          <Button onClick={() => void runReleaseConfirmed()} disabled={releasing}>
            {releasing ? <LoaderCircle className="size-4 animate-spin" /> : null}
            {releasing
              ? translate('components.status.bar.resource-manager.releasing', 'Releasing…')
              : translate(
                  'components.status.bar.resource-manager.releaseAction',
                  'Release sessions'
                )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
