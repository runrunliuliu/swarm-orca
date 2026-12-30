import { translate } from '@/i18n/i18n'
import { AUTO_EVOLVE_DELIVERY_ALLOW_KEYS } from '../../../../shared/auto-evolve-delivery-contract'
import type { AutoEvolveDeliveryPolicyEntry } from '../../../../shared/auto-evolve-center-types'
import { autoEvolveDeliveryRepoId } from './auto-evolve-delivery-settings-model'
import { deliveryAllowLabel, deliveryIntegrationLabel } from './delivery-settings-labels'

/** Read-only rendering of one project's stored/effective delivery policy. */
export function DeliveryPolicySummary({
  entry
}: {
  entry: AutoEvolveDeliveryPolicyEntry
}): React.JSX.Element {
  const policy = entry.policy
  return (
    <section className="ae-card flex flex-col gap-2 px-4 py-3" data-testid="ae-delivery-effective">
      <h3 className="text-xs font-semibold text-foreground">
        {translate(
          'auto.components.auto-evolve-center.delivery.effectiveTitle',
          'Effective delivery policy'
        )}
      </h3>
      {policy ? (
        <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11.5px]">
          <dt className="text-muted-foreground">
            {translate('auto.components.auto-evolve-center.delivery.state', 'State')}
          </dt>
          <dd className="text-foreground/90">
            {policy.enabled
              ? translate('auto.components.auto-evolve-center.delivery.enabled', 'Enabled')
              : translate(
                  'auto.components.auto-evolve-center.delivery.disabled',
                  'Disabled — manual delivery only'
                )}
          </dd>
          <dt className="text-muted-foreground">
            {translate('auto.components.auto-evolve-center.delivery.agent', 'Agent')}
          </dt>
          <dd className="font-mono text-foreground/90">{policy.agent ?? '—'}</dd>
          <dt className="text-muted-foreground">
            {translate('auto.components.auto-evolve-center.delivery.model', 'Model')}
          </dt>
          <dd className="font-mono text-foreground/90">{policy.model ?? 'Agent default'}</dd>
          <dt className="text-muted-foreground">
            {translate('auto.components.auto-evolve-center.delivery.target', 'Target')}
          </dt>
          <dd className="font-mono text-foreground/90">
            {policy.target
              ? `${policy.target.remote}/${policy.target.branch}`
              : translate(
                  'auto.components.auto-evolve-center.delivery.targetMissing',
                  'not configured'
                )}
          </dd>
          <dt className="text-muted-foreground">
            {translate('auto.components.auto-evolve-center.delivery.integration', 'Integration')}
          </dt>
          <dd className="text-foreground/90">{deliveryIntegrationLabel(policy.integration)}</dd>
          <dt className="text-muted-foreground">
            {translate('auto.components.auto-evolve-center.delivery.allowed', 'Allowed actions')}
          </dt>
          <dd className="text-foreground/90">
            {AUTO_EVOLVE_DELIVERY_ALLOW_KEYS.filter((key) => policy.allow[key])
              .map(deliveryAllowLabel)
              .join(', ') ||
              translate('auto.components.auto-evolve-center.delivery.none', 'none')}
          </dd>
          <dt className="text-muted-foreground">
            {translate(
              'auto.components.auto-evolve-center.delivery.limits',
              'Concurrency / retries'
            )}
          </dt>
          <dd className="text-foreground/90">
            {policy.maxConcurrent} / {policy.maxRetries}
            {typeof entry.maxActive === 'number'
              ? translate(
                  'auto.components.auto-evolve-center.delivery.effectiveCap',
                  ' · scheduler cap {{cap}}',
                  { cap: entry.maxActive }
                )
              : ''}
          </dd>
          <dt className="text-muted-foreground">
            {translate('auto.components.auto-evolve-center.delivery.repo', 'Repo')}
          </dt>
          <dd className="font-mono text-foreground/90">{autoEvolveDeliveryRepoId(entry.repo)}</dd>
        </dl>
      ) : (
        <p className="text-[11.5px] text-muted-foreground">
          {entry.error
            ? translate(
                'auto.components.auto-evolve-center.delivery.invalidStored',
                'Stored policy is invalid ({{error}}); edit and save to replace it.',
                { error: entry.error }
              )
            : translate(
                'auto.components.auto-evolve-center.delivery.notConfigured',
                'No delivery policy is stored for this project; every delivery stays manual.'
              )}
        </p>
      )}
    </section>
  )
}
