import { UnsealedCredentialNotice } from './UnsealedCredentialNotice'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, GitPullRequestArrow, LoaderCircle, Unlink } from 'lucide-react'
import type { GiteaConnectionStatus } from '../../../../shared/gitea-credentials'
import { Button } from '@/components/ui/button'
import { useMountedRef } from '@/hooks/useMountedRef'
import { readIpcErrorMessage } from '@/lib/ipc-error'
import { IntegrationCardDetails, IntegrationCardShell } from './integration-card-shell'
import { useIntegrationSubordinateRowClass } from './integration-card-presentation'
import type { GiteaStatus } from './integrations-pane-status'
import { usePreflightCardStatuses } from './source-control-preflight-card-status'
import { tokenProviderStatusLabel } from './token-source-control-status'
import { GiteaCredentialsDialog } from './gitea-credentials-dialog'
import { translate } from '@/i18n/i18n'

const API_TOKEN_DOCS_URL = 'https://docs.gitea.com/next/development/api-usage'

export function GiteaIntegrationCard(): React.JSX.Element {
  const { statuses, unavailable, refresh } = usePreflightCardStatuses('gitea')
  const status = unavailable ? 'unavailable' : statuses.giteaStatus
  const configured = status === 'configured'
  const mountedRef = useMountedRef()
  const subordinateRowClass = useIntegrationSubordinateRowClass('flex items-center gap-3')
  const [connection, setConnection] = useState<GiteaConnectionStatus | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [disconnectError, setDisconnectError] = useState<string | null>(null)
  const [connectionLoadFailed, setConnectionLoadFailed] = useState(false)
  const connectionLoadGenerationRef = useRef(0)

  const loadConnection = useCallback(async () => {
    const generation = ++connectionLoadGenerationRef.current
    try {
      const next = await window.api.gitea.status()
      if (mountedRef.current && generation === connectionLoadGenerationRef.current) {
        setConnection(next)
        setConnectionLoadFailed(false)
      }
    } catch {
      if (mountedRef.current && generation === connectionLoadGenerationRef.current) {
        setConnectionLoadFailed(true)
      }
    }
  }, [mountedRef])

  useEffect(() => {
    void loadConnection()
  }, [loadConnection])

  const currentConnection = connectionLoadFailed ? null : connection
  const credentialStatusKnown = currentConnection !== null
  const envManaged = currentConnection?.source === 'environment'
  const storedCredential = currentConnection?.source === 'stored'
  const account = currentConnection?.account ?? statuses.giteaAccount
  const baseUrl = currentConnection?.baseUrl ?? statuses.giteaBaseUrl

  const reloadCardState = (): void => {
    void loadConnection()
    refresh()
  }

  const handleDisconnect = async (): Promise<void> => {
    setDisconnecting(true)
    setDisconnectError(null)
    try {
      await window.api.gitea.disconnect()
    } catch (error) {
      if (mountedRef.current) {
        setDisconnectError(
          readIpcErrorMessage(error) ??
            translate(
              'auto.components.settings.gitea.integration.card.disconnectFailed',
              'Could not remove the saved Gitea / Forgejo credential.'
            )
        )
      }
    } finally {
      if (mountedRef.current) {
        setDisconnecting(false)
      }
      reloadCardState()
    }
  }

  return (
    <IntegrationCardShell
      icon={<GitPullRequestArrow className="size-5" />}
      name="Gitea / Forgejo"
      description={
        configured
          ? account
            ? translate(
                'auto.components.settings.token.source.control.integration.cards.0b5242f8a2',
                '{{value0}} · Pull requests and commit statuses',
                { value0: account }
              )
            : baseUrl
              ? translate(
                  'auto.components.settings.token.source.control.integration.cards.0b5242f8a2',
                  '{{value0}} · Pull requests and commit statuses',
                  { value0: baseUrl }
                )
              : translate(
                  'auto.components.settings.token.source.control.integration.cards.52f75876be',
                  'Pull requests and commit statuses for detected repositories'
                )
          : translate(
              'auto.components.settings.token.source.control.integration.cards.05863d2599',
              'Pull requests and commit statuses via the Gitea REST API.'
            )
      }
      checking={status === 'checking'}
      statusTone={configured ? 'connected' : 'attention'}
      statusLabel={tokenProviderStatusLabel({
        configured,
        hasAccount: Boolean(account),
        status,
        optional: true
      })}
      actions={
        status !== 'checking' && !envManaged && (credentialStatusKnown || connectionLoadFailed) ? (
          <Button
            variant={storedCredential ? 'outline' : 'default'}
            size="sm"
            onClick={() => setDialogOpen(true)}
          >
            {connectionLoadFailed
              ? translate(
                  'auto.components.settings.gitea.integration.card.replaceCredentials',
                  'Add or replace credentials'
                )
              : storedCredential
                ? translate(
                    'auto.components.settings.gitea.integration.card.edit',
                    'Edit credentials'
                  )
                : translate('auto.components.settings.gitea.integration.card.connect', 'Connect')}
          </Button>
        ) : null
      }
    >
      {status !== 'checking' ? (
        <IntegrationCardDetails>
          <UnsealedCredentialNotice
            protection={connection?.credentialProtection ?? null}
            credentialName={translate(
              'auto.components.settings.gitea.integration.card.credentialName',
              'Your Gitea / Forgejo credential'
            )}
          />
          {configured ? (
            <div className={subordinateRowClass}>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">
                  {account ??
                    baseUrl ??
                    translate(
                      'auto.components.settings.gitea.integration.card.accountUnknown',
                      'Gitea / Forgejo'
                    )}
                </p>
                {account && baseUrl ? (
                  <p className="truncate text-xs text-muted-foreground">{baseUrl}</p>
                ) : null}
              </div>
              {storedCredential ? (
                <button
                  onClick={() => void handleDisconnect()}
                  disabled={disconnecting}
                  aria-label={translate(
                    'auto.components.settings.gitea.integration.card.disconnect',
                    'Disconnect Gitea / Forgejo'
                  )}
                  className="rounded-md p-1 text-muted-foreground/50 transition-colors hover:text-destructive"
                >
                  {disconnecting ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Unlink className="size-3.5" />
                  )}
                </button>
              ) : null}
            </div>
          ) : null}
          {disconnectError ? <p className="text-xs text-destructive">{disconnectError}</p> : null}
          {connectionLoadFailed ? (
            <p role="alert" className="text-xs text-destructive">
              {translate(
                'auto.components.settings.gitea.integration.card.statusLoadFailed',
                'Could not check for a saved Gitea / Forgejo credential.'
              )}
            </p>
          ) : null}
          {credentialStatusKnown ? (
            <GiteaCardNote
              envManaged={envManaged}
              status={status}
              storedCredential={storedCredential}
            />
          ) : null}
          <div className="flex items-center gap-2">
            {!configured ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => window.api.shell.openUrl(API_TOKEN_DOCS_URL)}
              >
                <ExternalLink className="size-3.5 mr-1.5" />
                {translate(
                  'auto.components.settings.token.source.control.integration.cards.1a9475dace',
                  'Learn more'
                )}
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" onClick={reloadCardState}>
              {translate(
                'auto.components.settings.token.source.control.integration.cards.793a06e899',
                'Re-check'
              )}
            </Button>
          </div>
        </IntegrationCardDetails>
      ) : null}

      <GiteaCredentialsDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        initialBaseUrl={baseUrl}
        environmentManaged={envManaged}
        onConnected={reloadCardState}
      />
    </IntegrationCardShell>
  )
}

function GiteaCardNote(props: {
  envManaged: boolean
  status: GiteaStatus | 'unavailable'
  storedCredential: boolean
}): React.JSX.Element {
  if (props.status === 'unavailable') {
    return (
      <p className="text-xs text-muted-foreground">
        {translate(
          'auto.components.settings.token.source.control.integration.cards.0613928cb3',
          'Gitea status is not available in this runtime yet.'
        )}
      </p>
    )
  }
  if (props.envManaged) {
    return (
      <p className="text-xs text-muted-foreground">
        {translate(
          'auto.components.settings.gitea.integration.card.envManaged',
          'Configured via ORCA_GITEA_* environment variables. Unset them to manage this credential in Orca.'
        )}
      </p>
    )
  }
  if (props.status === 'not-authenticated') {
    return (
      <p className="text-xs text-muted-foreground">
        {props.storedCredential
          ? translate(
              'auto.components.settings.gitea.integration.card.storedAuthFailed',
              'The saved Gitea / Forgejo token could not authenticate. Edit it, or check the instance URL and token scopes.'
            )
          : translate(
              'auto.components.settings.token.source.control.integration.cards.19fb419c12',
              'Gitea credentials are configured but could not authenticate. Check the token, API base URL, and repository permissions, then restart Orca if environment variables changed.'
            )}
      </p>
    )
  }
  if (props.storedCredential) {
    return (
      <p className="text-xs text-muted-foreground">
        {translate(
          'auto.components.settings.gitea.integration.card.storedCredential',
          'Saved in Orca on this machine. ORCA_GITEA_* environment variables take precedence when set.'
        )}
      </p>
    )
  }
  return (
    <p className="text-xs text-muted-foreground">
      {translate(
        'auto.components.settings.gitea.integration.card.notConfigured',
        'Connect a Gitea or Forgejo instance with a personal access token. ORCA_GITEA_TOKEN and ORCA_GITEA_API_BASE_URL work too and take precedence.'
      )}
    </p>
  )
}
