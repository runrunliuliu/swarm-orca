import { basename } from 'node:path'
import { record, type JsonRecord } from '../../shared/codex-rollout-jsonl-cursor'
import { ensureNumber, extractString } from '../usage/usage-record-coercion'
import type { DevinSessionIndex } from './devin-session-index'
import type { DevinUsageParsedEvent } from './types'

export type DevinTranscriptParseContext = {
  /** sessions.db rows, keyed by session id; the transcript's own fields win. */
  sessionIndex: DevinSessionIndex
}

function firstMetricValue(
  sources: readonly (JsonRecord | undefined)[],
  keys: readonly string[]
): number {
  for (const source of sources) {
    if (!source) {
      continue
    }
    for (const key of keys) {
      const raw = source[key]
      const value = ensureNumber(raw)
      if (Number.isFinite(value) && (value > 0 || (value === 0 && typeof raw === 'number'))) {
        return value
      }
    }
  }
  return 0
}

const INPUT_KEYS = ['total_input_tokens', 'input_tokens', 'prompt_tokens'] as const
const OUTPUT_KEYS = ['output_tokens', 'completion_tokens'] as const
const CACHE_READ_KEYS = ['cache_read_tokens', 'cache_read_input_tokens'] as const
const CACHE_WRITE_KEYS = ['cache_creation_tokens', 'cache_creation_input_tokens'] as const
const CACHED_SUBSET_KEYS = ['cached_tokens'] as const

/**
 * One ATIF `steps[]` entry → one counted model call, or `null` when the step
 * carries no metrics (user/system/tool steps) or the metrics sum to zero.
 *
 * Token accounting, pinned against real transcripts and the ai-vault parser:
 *
 * - `prompt_tokens` already includes `cached_tokens` (OpenAI-style subset), so
 *   the subset lands in `cachedInputTokens` and `input - cached` is the fresh
 *   input the overview reports.
 * - Claude-style `cache_read`/`cache_creation` keys, when present, sit *outside*
 *   `prompt_tokens`: both are input-side, cache reads join the cached subset,
 *   cache writes count as fresh input.
 */
export function parseDevinUsageStep(
  step: unknown,
  context: {
    sessionId: string
    cwd: string | null
    transcriptModel: string | null
    dbModel: string | null
    occurrences: Map<string, number>
  }
): DevinUsageParsedEvent | null {
  const stepRecord = record(step)
  if (!stepRecord) {
    return null
  }
  const metadata = record(stepRecord.metadata)
  const metricSources = [
    record(stepRecord.metrics),
    record(metadata?.metrics),
    metadata,
    stepRecord
  ]
  const promptTokens = firstMetricValue(metricSources, INPUT_KEYS)
  const completionTokens = firstMetricValue(metricSources, OUTPUT_KEYS)
  const cacheReadTokens = firstMetricValue(metricSources, CACHE_READ_KEYS)
  const cacheWriteTokens = firstMetricValue(metricSources, CACHE_WRITE_KEYS)
  const cachedSubsetTokens = firstMetricValue(metricSources, CACHED_SUBSET_KEYS)
  const inputTokens = promptTokens + cacheReadTokens + cacheWriteTokens
  const outputTokens = completionTokens
  const cachedInputTokens = Math.min(cachedSubsetTokens + cacheReadTokens, inputTokens)
  const totalTokens = inputTokens + outputTokens
  if (totalTokens === 0) {
    return null
  }
  const timestamp = extractString(stepRecord.timestamp) ?? extractString(metadata?.created_at) ?? ''
  if (!timestamp) {
    return null
  }
  // Why: keyed on content, not step id, so a transcript re-exported under
  // agent_logs with re-stamped ids still dedupes against the transcripts copy.
  const contentKey = [timestamp, inputTokens, cachedInputTokens, outputTokens, 0].join(':')
  const occurrence = context.occurrences.get(contentKey) ?? 0
  context.occurrences.set(contentKey, occurrence + 1)
  return {
    sessionId: context.sessionId,
    timestamp,
    eventKey: `${contentKey}#${occurrence}`,
    model: extractString(stepRecord.model_name) ?? context.transcriptModel ?? context.dbModel,
    cwd: context.cwd,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    totalTokens
  }
}

export type DevinTranscriptParseResult = {
  sessionId: string
  cwd: string | null
  events: DevinUsageParsedEvent[]
}

/**
 * Parses one whole-document ATIF transcript (`*.json` under transcripts/ or
 * agent_logs/). Returns `null` for a document without a `steps` array.
 */
export function parseDevinTranscript(
  content: string,
  filePath: string,
  context: DevinTranscriptParseContext
): DevinTranscriptParseResult | null {
  let parsed: JsonRecord | undefined
  try {
    parsed = record(JSON.parse(content))
  } catch {
    return null
  }
  if (!parsed || !Array.isArray(parsed.steps)) {
    return null
  }
  const fileSessionId = basename(filePath).replace(/\.json$/, '')
  const sessionId =
    extractString(parsed.session_id) ?? extractString(parsed.sessionId) ?? fileSessionId
  const dbRow = context.sessionIndex.get(sessionId)
  const agent = record(parsed.agent)
  const transcriptModel =
    extractString(agent?.model_name) ??
    extractString(agent?.model) ??
    extractString(parsed.generation_model)
  const cwd = extractString(parsed.working_directory) ?? dbRow?.workingDirectory ?? null
  const stepContext = {
    sessionId,
    cwd,
    transcriptModel,
    dbModel: dbRow?.model ?? null,
    occurrences: new Map<string, number>()
  }
  const events: DevinUsageParsedEvent[] = []
  for (const step of parsed.steps) {
    const event = parseDevinUsageStep(step, stepContext)
    if (event) {
      events.push(event)
    }
  }
  return { sessionId, cwd, events }
}
