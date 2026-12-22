import type { UsageProviderId } from './usage-overview-types'

/**
 * One hue per usage provider, shared by every overview graphic (trend segments,
 * share bars, legends) so a provider keeps its color page-wide. The hues are
 * the `--usage-*` tokens in main.css — the documented categorical-color
 * exception to the monochrome rule. Class strings stay literal so Tailwind and
 * the static-class lint can see them.
 *
 * The record is exhaustive over `UsageProviderId`, so a provider added to the
 * union without a color fails the type check instead of rendering undefined.
 */
const PROVIDER_COLOR_CLASSES = {
  claude: 'bg-usage-claude',
  codex: 'bg-usage-codex',
  opencode: 'bg-usage-opencode',
  muse: 'bg-usage-muse',
  pi: 'bg-usage-pi',
  antigravity: 'bg-usage-antigravity',
  devin: 'bg-usage-devin',
  codebuddy: 'bg-usage-codebuddy',
  trae: 'bg-usage-trae'
} satisfies Record<UsageProviderId, string>

/** The color a provider's segments, share bar and legend chip all resolve through. */
export function usageProviderColorClass(id: UsageProviderId): string {
  return PROVIDER_COLOR_CLASSES[id]
}
