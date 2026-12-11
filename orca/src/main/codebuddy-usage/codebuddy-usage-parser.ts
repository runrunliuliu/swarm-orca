import { record, type JsonRecord } from '../../shared/codex-rollout-jsonl-cursor'
import { ensureNumber, extractString } from '../usage/usage-record-coercion'
import type { CodebuddyUsageParsedEvent } from './types'

export type CodebuddyUsageParseContext = {
  /** Session the file belongs to; wins over the record's own `sessionId` so
   *  subagent logs (`<session>/subagents/agent-*.jsonl`) fold into the parent. */
  sessionId: string
  /** Latest `cwd` seen on any record; per-record `cwd` wins when present. */
  cwd: string | null
  /** Per-file ordinal for content-identical events (see eventKey below). */
  occurrences: Map<string, number>
}

// Why: most lines are large tool/message payloads; skip JSON.parse for lines
// that cannot carry a `providerData.rawUsage` block.
const LINE_MARKER = 'rawUsage'

export function codebuddyLineMayMatter(line: string): boolean {
  return line.includes(LINE_MARKER)
}

function nestedNumber(source: JsonRecord | undefined, path: readonly string[]): number {
  let current: unknown = source
  for (const key of path) {
    current = record(current)?.[key]
  }
  return ensureNumber(current)
}

/**
 * One JSONL line → counted model calls. Only records whose `providerData`
 * carries `rawUsage` produce events — that block is the provider's own token
 * accounting for one request (`stepSeq` under a `conversationRequestId`), so
 * one event per record, no cross-record summing.
 *
 * Token accounting (OpenAI-style subsets, verified against real logs):
 *
 * - `prompt_tokens` includes the cached tokens reported under
 *   `prompt_tokens_details.cached_tokens` (also surfaced as
 *   `prompt_cache_hit_tokens` / top-level `cached_tokens`), so the cached
 *   figure is a subset of input.
 * - `completion_tokens_details.reasoning_tokens` (alias
 *   `completion_thinking_tokens`) is a subset of `completion_tokens`.
 * - `total_tokens` is trusted when present; otherwise input + output.
 */
export function parseCodebuddyUsageLine(
  line: string,
  context: CodebuddyUsageParseContext
): CodebuddyUsageParsedEvent[] {
  if (!codebuddyLineMayMatter(line)) {
    return []
  }
  let parsed: JsonRecord | undefined
  try {
    parsed = record(JSON.parse(line))
  } catch {
    return []
  }
  if (!parsed) {
    return []
  }
  const providerData = record(parsed.providerData)
  const rawUsage = record(providerData?.rawUsage)
  if (!rawUsage) {
    return []
  }
  const timestampMs = ensureNumber(parsed.timestamp)
  const date = timestampMs > 0 ? new Date(timestampMs) : null
  if (!date || Number.isNaN(date.getTime())) {
    return []
  }
  const timestamp = date.toISOString()

  const sessionId = context.sessionId
  const cwd = extractString(parsed.cwd) ?? context.cwd
  // Why: records without `cwd` inherit the latest one seen in this file.
  if (cwd) {
    context.cwd = cwd
  }
  const inputTokens = ensureNumber(rawUsage.prompt_tokens)
  const outputTokens = ensureNumber(rawUsage.completion_tokens)
  const reportedTotal = ensureNumber(rawUsage.total_tokens)
  const totalTokens = reportedTotal > 0 ? reportedTotal : inputTokens + outputTokens
  if (totalTokens === 0) {
    return []
  }
  const cachedInputTokens = Math.min(
    nestedNumber(record(rawUsage.prompt_tokens_details), ['cached_tokens']) ||
      ensureNumber(rawUsage.prompt_cache_hit_tokens) ||
      ensureNumber(rawUsage.cached_tokens),
    inputTokens
  )
  const reasoningOutputTokens = Math.min(
    nestedNumber(record(rawUsage.completion_tokens_details), ['reasoning_tokens']) ||
      ensureNumber(rawUsage.completion_thinking_tokens),
    outputTokens
  )
  // Why: keyed on content, not record id, so a fork's copy of the same request
  // still dedupes; the ordinal keeps genuinely identical repeats apart.
  const contentKey = [
    timestamp,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens
  ].join(':')
  const occurrence = context.occurrences.get(contentKey) ?? 0
  context.occurrences.set(contentKey, occurrence + 1)
  return [
    {
      sessionId,
      timestamp,
      eventKey: `${contentKey}#${occurrence}`,
      model:
        extractString(providerData?.model) ??
        extractString(providerData?.requestModelId) ??
        extractString(providerData?.requestModelName),
      cwd,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      reasoningOutputTokens,
      totalTokens
    }
  ]
}
