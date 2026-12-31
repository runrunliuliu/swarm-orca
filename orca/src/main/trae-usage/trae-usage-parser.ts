import { record, type JsonRecord } from '../../shared/codex-rollout-jsonl-cursor'
import { ensureNumber, extractString } from '../usage/usage-record-coercion'
import type { TraeUsageParsedEvent } from './types'

export type TraeUsageParseContext = {
  /** Session the rollout file belongs to (from its filename); session_meta may refine it. */
  sessionId: string
  /** Latest `cwd` seen on session_meta/turn_context records. */
  cwd: string | null
  /** Latest `model` seen on turn_context records. */
  model: string | null
  /** request identity → counts signature, so a re-emitted record counts once per file. */
  seenRequests: Map<string, string>
}

// Why: most lines are large tool/message payloads; only these types can carry usage.
const USAGE_MARKER = 'token_usage_record'
const CONTEXT_MARKERS = ['session_meta', 'turn_context'] as const

export function traeLineKind(line: string): 'usage' | 'context' | null {
  if (line.includes(USAGE_MARKER)) {
    return 'usage'
  }
  for (const marker of CONTEXT_MARKERS) {
    if (line.includes(`"${marker}"`)) {
      return 'context'
    }
  }
  return null
}

function recordTimestamp(parsed: JsonRecord): string | null {
  const raw = extractString(parsed.timestamp)
  if (!raw) {
    return null
  }
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

function extractModel(payload: JsonRecord): string | null {
  const perModel = record(payload.per_model_token_usage)
  const entries = perModel?.entries
  if (Array.isArray(entries) && entries.length === 1) {
    const identity = record(record(entries[0])?.identity)
    const model = extractString(identity?.model)
    if (model) {
      return model
    }
  }
  return null
}

// Cache fields the traecli Rust structs can serialize; the built-in `trae`
// gateway omits all of them, so presence — not value — is the telemetry signal.
const CACHE_READ_KEYS = ['cached_input_tokens', 'cachedInputTokens'] as const
const CACHE_CREATION_KEYS = ['cache_creation_input_tokens', 'cacheCreationInputTokens'] as const
const CACHE_TELEMETRY_KEYS = [...CACHE_READ_KEYS, ...CACHE_CREATION_KEYS] as const

function firstFiniteNumber(source: JsonRecord | undefined, keys: readonly string[]): number | null {
  if (!source) {
    return null
  }
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
  }
  return null
}

function perModelUsageRecords(payload: JsonRecord): JsonRecord[] {
  const entries = record(payload.per_model_token_usage)?.entries
  if (!Array.isArray(entries)) {
    return []
  }
  const usages: JsonRecord[] = []
  for (const entry of entries) {
    const usage = record(record(entry)?.usage)
    if (usage) {
      usages.push(usage)
    }
  }
  return usages
}

function hasCacheStats(payload: JsonRecord): boolean {
  const contextUsage = record(payload.context_usage) ?? record(payload.contextUsage)
  const cacheStats = record(contextUsage?.cache_stats) ?? record(contextUsage?.cacheStats)
  return cacheStats !== undefined && Object.keys(cacheStats).length > 0
}

/**
 * `cached_input_tokens` is a subset of `input_tokens`; per-model entries carry
 * the same split under camelCase keys and only serve as the fallback when the
 * top-level usage omits it. `reported` is true when any cache field — read,
 * creation, per-model, or `cacheStats` — was actually serialized.
 */
function extractCacheTelemetry(
  usage: JsonRecord,
  payload: JsonRecord,
  inputTokens: number
): { cachedInputTokens: number; reported: boolean } {
  const perModelUsages = perModelUsageRecords(payload)
  const perModelCached = perModelUsages.reduce<number | null>((sum, entry) => {
    const value = firstFiniteNumber(entry, CACHE_READ_KEYS)
    return value === null ? sum : (sum ?? 0) + value
  }, null)
  const cachedInputTokens = Math.min(
    firstFiniteNumber(usage, CACHE_READ_KEYS) ?? perModelCached ?? 0,
    inputTokens
  )
  const reported =
    firstFiniteNumber(usage, CACHE_TELEMETRY_KEYS) !== null ||
    perModelUsages.some((entry) => firstFiniteNumber(entry, CACHE_TELEMETRY_KEYS) !== null) ||
    hasCacheStats(payload)
  return { cachedInputTokens, reported }
}

/** session_meta / turn_context carry no tokens but pin cwd (and session id) for later events. */
function applyContextLine(line: string, context: TraeUsageParseContext): void {
  let parsed: JsonRecord | undefined
  try {
    parsed = record(JSON.parse(line))
  } catch {
    return
  }
  if (!parsed) {
    return
  }
  const payload = record(parsed.payload)
  const type = extractString(parsed.type)
  if (type === 'session_meta' && payload) {
    const sessionId = extractString(payload.session_id) ?? extractString(payload.id)
    if (sessionId) {
      context.sessionId = sessionId
    }
  }
  const cwd = extractString(payload?.cwd)
  if (cwd) {
    context.cwd = cwd
  }
  if (type === 'turn_context') {
    const model = extractString(payload?.model)
    if (model) {
      context.model = model
    }
  }
}

/**
 * One JSONL line → counted model calls. Only `token_usage_record` records
 * produce events: `payload.usage` is the provider's per-request counter block
 * (verified against traecli 0.209–0.225 rollouts and the swarm ledger's
 * `trae_jsonl` contract), while `thread_token_usage` is cumulative and
 * `event_msg/token_count` mirrors are diagnostics — neither is summed here.
 *
 * Token accounting (OpenAI-style subsets, same convention as Codex):
 *
 * - `cached_input_tokens` is a subset of `input_tokens`.
 * - `reasoning_output_tokens` is a subset of `output_tokens`.
 * - `total_tokens` is trusted when present; otherwise input + output.
 * - `cache_creation_input_tokens` has no bucket in the shared rollup shape and
 *   is left out of the subset counters (it is still inside `total_tokens`); its
 *   presence still marks the record's cache split as reported.
 */
export function parseTraeUsageLine(
  line: string,
  context: TraeUsageParseContext
): TraeUsageParsedEvent[] {
  const kind = traeLineKind(line)
  if (kind === 'context') {
    applyContextLine(line, context)
    return []
  }
  if (kind !== 'usage') {
    return []
  }
  let parsed: JsonRecord | undefined
  try {
    parsed = record(JSON.parse(line))
  } catch {
    return []
  }
  if (!parsed || extractString(parsed.type) !== 'token_usage_record') {
    return []
  }
  const payload = record(parsed.payload)
  const usage = record(payload?.usage)
  if (!payload || !usage) {
    return []
  }
  const timestamp = recordTimestamp(parsed)
  if (!timestamp) {
    return []
  }

  const threadId = extractString(payload.thread_id)
  const turnId = extractString(payload.turn_id)
  const responseId = extractString(payload.response_id)
  const requestKey = [threadId, turnId, responseId].filter(Boolean).join('|')
  const inputTokens = ensureNumber(usage.input_tokens)
  const outputTokens = ensureNumber(usage.output_tokens)
  const reportedTotal = ensureNumber(usage.total_tokens)
  const totalTokens = reportedTotal > 0 ? reportedTotal : inputTokens + outputTokens
  if (totalTokens === 0) {
    return []
  }
  const { cachedInputTokens, reported: cacheReported } = extractCacheTelemetry(
    usage,
    payload,
    inputTokens
  )
  const reasoningOutputTokens = Math.min(ensureNumber(usage.reasoning_output_tokens), outputTokens)

  // Why: the same request is re-emitted verbatim on resume/fork; identical
  // counts under one request identity are a duplicate, different counts are
  // genuinely new evidence — the counts signature keeps both apart.
  const countsSignature = [
    inputTokens,
    cachedInputTokens,
    cacheReported ? 1 : 0,
    outputTokens,
    reasoningOutputTokens,
    totalTokens
  ].join(',')
  const ordinal = typeof parsed.ordinal === 'number' ? parsed.ordinal : ''
  const dedupeKey = requestKey || `${timestamp}:${ordinal}`
  if (context.seenRequests.get(dedupeKey) === countsSignature) {
    return []
  }
  context.seenRequests.set(dedupeKey, countsSignature)

  return [
    {
      sessionId: context.sessionId,
      timestamp,
      eventKey: `${dedupeKey}|${countsSignature}`,
      model: extractModel(payload) ?? context.model,
      cwd: context.cwd,
      inputTokens,
      cachedInputTokens,
      cacheReported,
      outputTokens,
      reasoningOutputTokens,
      totalTokens
    }
  ]
}
