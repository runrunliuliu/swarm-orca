import type { UsageProviderId } from './usage-overview-types'

/**
 * One hue per usage provider, shared by every overview graphic (trend segments,
 * share bars, legends) so a provider keeps its color page-wide. The hues are
 * the `--usage-*` tokens in main.css — the documented categorical-color
 * exception to the monochrome rule. Class strings stay literal so Tailwind and
 * the static-class lint can see them.
 */
const PROVIDER_COLOR_CLASSES = {
  claude: 'bg-usage-claude',
  codex: 'bg-usage-codex',
  opencode: 'bg-usage-opencode',
  muse: 'bg-usage-muse',
  pi: 'bg-usage-pi',
  antigravity: 'bg-usage-antigravity'
} satisfies Record<UsageProviderId, string>

// Widened view so an id the map does not know (a provider added to the union
// before its color entry) still resolves instead of reading `undefined`.
const PROVIDER_COLOR_LOOKUP: Readonly<Partial<Record<UsageProviderId, string>>> =
  PROVIDER_COLOR_CLASSES

const FALLBACK_COLOR_CLASSES = Object.values(PROVIDER_COLOR_CLASSES)

/** Deterministic color for any provider id, mapped or not. */
export function usageProviderColorClass(id: UsageProviderId): string {
  const mapped = PROVIDER_COLOR_LOOKUP[id]
  if (mapped !== undefined) {
    return mapped
  }
  let hash = 0
  for (const char of id) {
    hash = (hash * 31 + char.charCodeAt(0)) | 0
  }
  return FALLBACK_COLOR_CLASSES[(hash >>> 0) % FALLBACK_COLOR_CLASSES.length]
}
