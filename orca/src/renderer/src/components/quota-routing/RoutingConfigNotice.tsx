import type { QuotaRoutingStatus } from '../../../../shared/agent-quota-routing-types'
import { translate } from '@/i18n/i18n'
import { ConfigPathChip } from './ConfigPathChip'

/** Header chip when the config loaded; the recovery copy when it did not. */
export function RoutingConfigNotice({
  status
}: {
  status: QuotaRoutingStatus | null
}): React.JSX.Element | null {
  if (!status) {
    return null
  }
  if (status.configLoaded) {
    return status.configPath ? <ConfigPathChip configPath={status.configPath} /> : null
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-xs font-medium text-foreground">
        {status.configError
          ? translate(
              'auto.components.quota-routing.QuotaRoutingPage.configInvalid',
              'Routing config is invalid'
            )
          : translate(
              'auto.components.quota-routing.QuotaRoutingPage.configMissing',
              'No routing config found — advisory routing is off'
            )}
      </span>
      <span className="text-xs text-muted-foreground">
        {status.configError
          ? translate(
              'auto.components.quota-routing.QuotaRoutingPage.configInvalidHint',
              'Fix the file, then reload to pick up the changes.'
            )
          : translate(
              'auto.components.quota-routing.QuotaRoutingPage.configMissingHint',
              'Create agent-quota-routing.json in the Orca user data directory to enable pool-aware suggestions.'
            )}
      </span>
      {status.configPath ? <ConfigPathChip configPath={status.configPath} /> : null}
    </div>
  )
}
