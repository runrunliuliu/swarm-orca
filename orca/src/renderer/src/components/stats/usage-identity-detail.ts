import { translate } from '@/i18n/i18n'

export type UsageIdentityFields = {
  model?: string | null
  provider?: string | null
  candidateId?: string | null
  poolId?: string | null
  identityMatch?: string | null
}

/**
 * Attribution note under a model row (issue #290): the pool/candidate come from
 * the *current* routing config — an inference, labelled as such — while a
 * missing provider or an ambiguous match is stated instead of guessed. Rows
 * from sources that record no provider simply omit that clause.
 */
export function usageIdentityDetail(row: UsageIdentityFields): string | undefined {
  const parts: string[] = []
  if ((row.provider === null || row.provider === undefined) && row.model) {
    parts.push(
      translate('auto.components.stats.PiUsagePane.providerNotRecorded', 'provider not recorded')
    )
  }
  if (row.poolId) {
    parts.push(
      translate(
        'auto.components.stats.PiUsagePane.poolFromConfig',
        'pool {{value0}} (current config)',
        { value0: row.poolId }
      )
    )
  } else if (row.identityMatch === 'ambiguous') {
    parts.push(
      translate('auto.components.stats.PiUsagePane.multipleCandidates', 'multiple candidates match')
    )
  } else if (row.identityMatch === 'none') {
    parts.push(translate('auto.components.stats.PiUsagePane.noRoutingMatch', 'no routing match'))
  }
  return parts.length > 0 ? parts.join(' • ') : undefined
}
