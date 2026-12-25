import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ExternalLink, LoaderCircle, Lock } from 'lucide-react'
import { useAppStore } from '@/store'
import { useMountedRef } from '@/hooks/useMountedRef'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { hasRemoteProviderRuntime } from '@/lib/provider-runtime-context'
import { preventOutsideDismissWhenDirty } from '@/lib/outside-dismiss-guard'
import { translate } from '@/i18n/i18n'

const API_TOKEN_DOCS_URL = 'https://docs.gitea.com/next/development/api-usage'

type ConnectState = 'idle' | 'connecting' | 'error'

type GiteaCredentialsDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialBaseUrl?: string | null
  environmentManaged?: boolean
  onConnected?: () => void
  overlayClassName?: string
  contentClassName?: string
}

export function GiteaCredentialsDialog({
  open,
  onOpenChange,
  initialBaseUrl,
  environmentManaged = false,
  onConnected,
  overlayClassName,
  contentClassName
}: GiteaCredentialsDialogProps): React.JSX.Element {
  const settings = useAppStore((s) => s.settings)
  const mountedRef = useMountedRef()
  const tokenId = useId()
  const baseUrlId = useId()
  const errorId = useId()

  const [token, setToken] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [connectState, setConnectState] = useState<ConnectState>('idle')
  const [connectError, setConnectError] = useState<string | null>(null)
  const baselineRef = useRef({ baseUrl: '' })

  useLayoutEffect(() => {
    if (!open) {
      return
    }
    const seedBaseUrl = initialBaseUrl ?? ''
    baselineRef.current = { baseUrl: seedBaseUrl }
    setBaseUrl(seedBaseUrl)
    setToken('')
    setConnectState('idle')
    setConnectError(null)
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed on `open` alone: a status refresh mid-edit must not overwrite what the user is typing.
  }, [open])

  const remoteRuntime = hasRemoteProviderRuntime(settings)
  const locked = environmentManaged
  const connecting = connectState === 'connecting'
  const canSubmit = !locked && !connecting && Boolean(token.trim())

  const clearErrorOnEdit = (): void => {
    if (connectState === 'error') {
      setConnectState('idle')
      setConnectError(null)
    }
  }

  const handleOpenChange = (nextOpen: boolean): void => {
    if (!connecting) {
      onOpenChange(nextOpen)
    }
  }

  const isDraftDirty = (): boolean => baseUrl !== baselineRef.current.baseUrl || token !== ''
  const guardOutsideDismiss = preventOutsideDismissWhenDirty(isDraftDirty)

  const handleConnect = async (): Promise<void> => {
    if (!canSubmit) {
      return
    }
    setConnectState('connecting')
    setConnectError(null)
    try {
      const result = await window.api.gitea.connect({
        token: token.trim(),
        baseUrl: baseUrl.trim() || null
      })
      if (!mountedRef.current) {
        return
      }
      if (result.ok) {
        setToken('')
        setConnectState('idle')
        onOpenChange(false)
        onConnected?.()
        return
      }
      setConnectState('error')
      setConnectError(result.error)
    } catch (error) {
      if (mountedRef.current) {
        setConnectState('error')
        setConnectError(
          error instanceof Error
            ? error.message
            : translate(
                'auto.components.settings.gitea.credentials.dialog.connectFailed',
                'Connection failed'
              )
        )
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        overlayClassName={overlayClassName}
        className={cn('sm:max-w-lg', contentClassName)}
        onPointerDownOutside={guardOutsideDismiss}
        onInteractOutside={guardOutsideDismiss}
        onKeyDown={(event) => {
          if (!(event.target instanceof HTMLInputElement)) {
            return
          }
          if (event.key === 'Enter' && canSubmit) {
            event.preventDefault()
            void handleConnect()
          }
        }}
      >
        <DialogHeader className="gap-3">
          <DialogTitle className="leading-tight">
            {translate(
              'auto.components.settings.gitea.credentials.dialog.title',
              'Connect Gitea / Forgejo'
            )}
          </DialogTitle>
          <DialogDescription>
            {translate(
              'auto.components.settings.gitea.credentials.dialog.description',
              'Save a personal access token for your Gitea or Forgejo instance to manage pull requests, comments, and merges.'
            )}
          </DialogDescription>
        </DialogHeader>
        {locked ? (
          <p className="text-xs text-muted-foreground">
            {translate(
              'auto.components.settings.gitea.credentials.dialog.environmentManaged',
              'Gitea / Forgejo is already configured through ORCA_GITEA_TOKEN, which takes precedence. Unset it to manage this credential in Orca.'
            )}
          </p>
        ) : (
          <div className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor={tokenId} className="text-xs">
                {translate(
                  'auto.components.settings.gitea.credentials.dialog.token',
                  'Personal access token'
                )}
              </Label>
              <Input
                id={tokenId}
                autoFocus
                type="password"
                placeholder={translate(
                  'auto.components.settings.gitea.credentials.dialog.tokenPlaceholder',
                  'Gitea / Forgejo access token'
                )}
                value={token}
                onChange={(event) => {
                  setToken(event.target.value)
                  clearErrorOnEdit()
                }}
                disabled={connecting}
                aria-invalid={connectState === 'error'}
                aria-describedby={connectState === 'error' ? errorId : undefined}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={baseUrlId} className="text-xs">
                {translate(
                  'auto.components.settings.gitea.credentials.dialog.baseUrl',
                  'Instance URL (optional)'
                )}
              </Label>
              <Input
                id={baseUrlId}
                placeholder={translate(
                  'auto.components.settings.gitea.credentials.dialog.baseUrlPlaceholder',
                  'https://gitea.example.com or http://127.0.0.1:3000'
                )}
                value={baseUrl}
                onChange={(event) => {
                  setBaseUrl(event.target.value)
                  clearErrorOnEdit()
                }}
                disabled={connecting}
              />
            </div>
            {connectState === 'error' && connectError ? (
              <p id={errorId} className="text-xs text-destructive">
                {connectError}
              </p>
            ) : null}
            <div className="space-y-2 text-xs leading-relaxed text-muted-foreground">
              <p>
                {translate(
                  'auto.components.settings.gitea.credentials.dialog.hint',
                  'Provide your instance URL to verify the token immediately, or leave it blank to derive the API URL from each repository remote.'
                )}
              </p>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline"
                onClick={() => window.api.shell.openUrl(API_TOKEN_DOCS_URL)}
              >
                <ExternalLink className="size-3" />
                {translate(
                  'auto.components.settings.gitea.credentials.dialog.docsLink',
                  'Gitea API token docs'
                )}
              </button>
            </div>
            <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground/70">
              <Lock className="size-3 mt-0.5 shrink-0" />
              {remoteRuntime
                ? translate(
                    'auto.components.settings.gitea.credentials.dialog.remoteRuntime',
                    'Stored on this machine, not on the active remote runtime — set ORCA_GITEA_TOKEN there instead. Environment variables always take precedence over what you save here.'
                  )
                : translate(
                    'auto.components.settings.gitea.credentials.dialog.storageNote',
                    'Stored on this machine with encrypted storage when the OS keychain is available. ORCA_GITEA_* environment variables always take precedence over what you save here.'
                  )}
            </p>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={connecting}>
            {translate('auto.components.settings.gitea.credentials.dialog.cancel', 'Cancel')}
          </Button>
          <Button onClick={() => void handleConnect()} disabled={!canSubmit}>
            {connecting ? (
              <>
                <LoaderCircle className="size-4 animate-spin" />
                {translate(
                  'auto.components.settings.gitea.credentials.dialog.verifying',
                  'Verifying...'
                )}
              </>
            ) : (
              translate('auto.components.settings.gitea.credentials.dialog.connect', 'Connect')
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
