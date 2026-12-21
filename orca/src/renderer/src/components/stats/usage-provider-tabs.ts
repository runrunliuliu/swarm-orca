import type {
  UsageProviderCatalog,
  UsageProviderCatalogEntry
} from '../../../../shared/pi-usage-types'
import { translate } from '@/i18n/i18n'
import { AntigravityUsagePane } from './AntigravityUsagePane'
import { ClaudeUsagePane } from './ClaudeUsagePane'
import { CodebuddyUsagePane } from './CodebuddyUsagePane'
import { CodexUsagePane } from './CodexUsagePane'
import { DevinUsagePane } from './DevinUsagePane'
import { MuseUsagePane } from './MuseUsagePane'
import { OpenCodeUsagePane } from './OpenCodeUsagePane'
import { PiUsagePane } from './PiUsagePane'
import { TraeUsagePane } from './TraeUsagePane'
import { USAGE_PROVIDER_IDS, type UsageProviderId } from './usage-overview-types'

/** Tabs that are not usage sources: the combined overview, and Grok's subscription page. */
export type UsageNonProviderTab = 'overview' | 'grok'
export type UsageTab = UsageNonProviderTab | UsageProviderId

export function isUsageProviderId(value: string): value is UsageProviderId {
  return USAGE_PROVIDER_IDS.some((id) => id === value)
}

/**
 * One component per source. This is the renderer's only provider → detail-page mapping; the
 * tab list itself is derived from `usageProviderCatalog:get`, so which sources appear (and in
 * which order) is not decided here.
 */
export const USAGE_PROVIDER_PANES: Readonly<Record<UsageProviderId, () => React.JSX.Element>> = {
  claude: ClaudeUsagePane,
  codex: CodexUsagePane,
  opencode: OpenCodeUsagePane,
  muse: MuseUsagePane,
  pi: PiUsagePane,
  antigravity: AntigravityUsagePane,
  devin: DevinUsagePane,
  codebuddy: CodebuddyUsagePane,
  trae: TraeUsagePane
}

/**
 * Tab labels stay in the renderer because they are translated strings; the catalog's `label`
 * is the main-process product name and is used only when a pane has no translation (see
 * `usageProviderTabLabel`). The four older sources keep the exact wording they had before
 * issue #211 so the settings page does not silently rename them.
 */
export function usageProviderTabLabel(id: UsageProviderId, fallback?: string | null): string {
  switch (id) {
    case 'claude':
      return translate('auto.components.stats.StatsPane.85457c02fe', 'Claude')
    case 'codex':
      return translate('auto.components.stats.StatsPane.7d26110cea', 'Codex')
    case 'opencode':
      return translate('auto.components.stats.StatsPane.1e696db2f6', 'OpenCode')
    case 'muse':
      return translate('auto.lib.agent.catalog.muse_label', 'Muse')
    case 'pi':
      return translate('auto.lib.agent.catalog.302934c5d9', 'Pi')
    case 'antigravity':
      return translate('auto.lib.agent.catalog.691dd11789', fallback ?? 'Antigravity')
    case 'devin':
      return translate('auto.lib.agent.catalog.fc80296033', fallback ?? 'Devin')
    case 'codebuddy':
      return translate('auto.lib.agent.catalog.codebuddy_label', fallback ?? 'CodeBuddy')
    case 'trae':
      return translate('auto.lib.agent.catalog.060d152fb5', fallback ?? 'Trae')
  }
}

export type UsageTabOption = { id: UsageTab; label: string }

export const OVERVIEW_TAB_LABEL = (): string =>
  translate('auto.components.stats.StatsPane.b2cf4310ce', 'Overview')

export const GROK_TAB_LABEL = (): string =>
  translate('auto.components.stats.StatsPane.grokUsageTab', 'Grok')

/**
 * The settings page's tab list: overview, then every source the catalog lists in catalog
 * order, then Grok's subscription page. A `null` catalog (not loaded yet, or the read failed)
 * yields only the non-source tabs — the caller renders the reason separately instead of
 * pretending the list is empty.
 */
export function buildUsageTabOptions(catalog: UsageProviderCatalog | null): UsageTabOption[] {
  const providerTabs: UsageTabOption[] = []
  for (const entry of catalog?.providers ?? []) {
    if (!isUsageProviderId(entry.id)) {
      continue
    }
    providerTabs.push({ id: entry.id, label: usageProviderTabLabel(entry.id, entry.label) })
  }
  return [
    { id: 'overview', label: OVERVIEW_TAB_LABEL() },
    ...providerTabs,
    { id: 'grok', label: GROK_TAB_LABEL() }
  ]
}

/** Catalog entry for a source, when the catalog loaded and lists it. */
export function catalogEntryFor(
  catalog: UsageProviderCatalog | null,
  id: UsageProviderId
): UsageProviderCatalogEntry | null {
  return catalog?.providers.find((entry) => entry.id === id) ?? null
}

/**
 * Catalog order, restricted to the ids this build has panes for. An *absent* catalog means "not
 * read yet": the renderer's own id list is used so the overview still renders what it measured.
 * A catalog that arrived and lists nothing is authoritative — it is the main process telling this
 * build which sources exist — so it is honoured instead of being replaced by a local default.
 */
export function orderedProviderIds(catalog: UsageProviderCatalog | null): UsageProviderId[] {
  if (!catalog) {
    return [...USAGE_PROVIDER_IDS]
  }
  const ordered: UsageProviderId[] = []
  for (const entry of catalog.providers) {
    if (isUsageProviderId(entry.id)) {
      ordered.push(entry.id)
    }
  }
  return ordered
}
