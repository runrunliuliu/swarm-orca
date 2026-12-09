/**
 * A minimal protobuf wire-format reader for the Antigravity (`agy`) conversation database,
 * plus the decoders for the three messages this source needs.
 *
 * **Why hand-rolled:** `orca/package.json` has no protobuf runtime and this source reads three
 * fixed message shapes out of one SQLite file, so a ~120-line wire reader is cheaper than a
 * dependency, a codegen step and a `.proto` copy that would drift from the CLI. Only the four
 * wire types are implemented (varint, length-delimited, fixed32, fixed64); groups are not, and
 * the CLI does not emit them.
 *
 * **Field semantics are not guessed.** They were read out of the embedded
 * `FileDescriptorProto` of `third_party/jetski/cortex_pb/cortex.proto` inside the installed
 * `agy` binary (the Go proto descriptors carry the field names verbatim), then cross-checked
 * against this host's conversations. Specifically:
 *
 * - `gen_metadata.data` decodes as `exa.cortex_pb.CortexStepGeneratorMetadata`:
 *   `1 chat_model`, `2 step_indices` (packed int32), `4 execution_id` (string).
 * - its `chat_model` is `exa.cortex_pb.ChatModelMetadata`: `3 model` (enum
 *   `exa.codeium_common_pb.Model`), `4 usage` (`ModelUsageStats`), `5 model_cost` (float),
 *   `13 credit_cost`, `19 response_model` (string), `20 custom_metadata` (map<string,string>),
 *   `21 model_display_name` (string).
 * - that `usage` is `exa.codeium_common_pb.ModelUsageStats`: `1 model`, `2 input_tokens`,
 *   `3 output_tokens`, `4 cache_write_tokens`, `5 cache_read_tokens`, `6 api_provider`,
 *   `9 thinking_output_tokens`, `10 response_output_tokens`.
 * - `steps.metadata` decodes as `exa.cortex_pb.CortexStepMetadata`, whose timestamp fields are
 *   `1 created_at`, `32 started_at`, `8 completed_at` (`google.protobuf.Timestamp`).
 * - `trajectory_metadata_blob.data` decodes as `exa.cortex_pb.CortexTrajectoryMetadata`, whose
 *   `7 workspace_uris` is a repeated string — the conversation's workspace, inside the same db.
 *
 * Measurements that pinned the *accounting* (all nine conversation databases on this host, 320
 * generations total):
 *
 * - `output_tokens == thinking_output_tokens + response_output_tokens` on every generation.
 * - `input_tokens` is the **uncached** prompt: `ChatStartMetadata.context_window_metadata
 *   .estimated_tokens_used` for a generation matched the previous generation's
 *   `input + cache_write + cache_read` within a per-conversation constant (the system prompt
 *   and tool definitions that the token counters do not bill separately). Reading
 *   `input_tokens` as a total that already contains `cache_read_tokens` contradicts that by an
 *   order of magnitude — e.g. generation 2 of `179d5b76…` reports `input=2160`,
 *   `cache_read=13433`, while the CLI estimates the context at 14297 tokens.
 * - `steps.metadata.model_usage` summed over every step equals `gen_metadata…usage` summed over
 *   every generation, exactly, for all nine databases (29,309,586 tokens each way), and the
 *   number of steps carrying `model_usage` equals the number of generation rows. Two
 *   independent tables therefore agree that counting generation rows counts each model call
 *   once.
 *
 * Every decoder here is total: truncated or malformed bytes yield `null`/`[]` instead of
 * throwing, because a half-written row is normal for a live CLI (the row is inserted when the
 * generation starts and filled in when it completes).
 */

const [WIRE_VARINT, WIRE_FIXED64, WIRE_LENGTH_DELIMITED, WIRE_FIXED32] = [0, 1, 2, 5]

/** `BYTES` is a view into the caller's buffer; callers copy what they keep. */
export type ProtoField = {
  field: number
  wireType: number
  /** Present for `WIRE_VARINT`; `null` for every other wire type. */
  varint: number | null
  /** Present for `WIRE_LENGTH_DELIMITED`. */
  bytes: Uint8Array | null
}

type Cursor = { offset: number }

function readVarint(buffer: Uint8Array, cursor: Cursor): number | null {
  let result = 0
  let shift = 0
  while (true) {
    // Why `.at()` and not an index: the typed-array read is `number | undefined` under
    // `noUncheckedIndexedAccess`, and this one check is what keeps `undefined` out of the
    // arithmetic below — an `as number` would rely on a second bounds check never drifting.
    const byte = buffer.at(cursor.offset)
    if (byte === undefined) {
      return null
    }
    cursor.offset += 1
    // Why `*`/`+` rather than `|=`: JS bitwise operators truncate to 32 bits, and the CLI
    // stores int64 fields (checkpoint indices of -1, packed experiment ids) as full varints.
    result += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) {
      return result
    }
    shift += 7
    if (shift > 63) {
      // A longer varint is not a field of any message this source reads.
      return null
    }
  }
}

function skipField(buffer: Uint8Array, cursor: Cursor, wireType: number): boolean {
  switch (wireType) {
    case WIRE_VARINT:
      return readVarint(buffer, cursor) !== null
    case WIRE_LENGTH_DELIMITED: {
      const length = readVarint(buffer, cursor)
      if (length === null) {
        return false
      }
      cursor.offset += length
      return cursor.offset <= buffer.length
    }
    case WIRE_FIXED64:
    case WIRE_FIXED32:
      cursor.offset += wireType === WIRE_FIXED64 ? 8 : 4
      return cursor.offset <= buffer.length
    default:
      return false
  }
}

/**
 * One message's fields, in wire order.
 *
 * Stops at the first field it cannot read (truncation, an unknown wire type) and returns what
 * it already decoded: a partially written row still yields the fields written before the cut,
 * which is what makes an in-flight generation readable without throwing.
 */
export function readProtoFields(buffer: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = []
  const cursor: Cursor = { offset: 0 }
  while (cursor.offset < buffer.length) {
    const key = readVarint(buffer, cursor)
    if (key === null) {
      break
    }
    const field = Math.floor(key / 8)
    const wireType = key % 8
    if (field === 0) {
      break
    }
    if (wireType === WIRE_LENGTH_DELIMITED) {
      const length = readVarint(buffer, cursor)
      if (length === null || length < 0 || cursor.offset + length > buffer.length) {
        break
      }
      fields.push({
        field,
        wireType,
        varint: null,
        bytes: buffer.subarray(cursor.offset, cursor.offset + length)
      })
      cursor.offset += length
      continue
    }
    if (wireType === WIRE_VARINT) {
      const value = readVarint(buffer, cursor)
      if (value === null) {
        break
      }
      fields.push({ field, wireType, varint: value, bytes: null })
      continue
    }
    if (!skipField(buffer, cursor, wireType)) {
      break
    }
    fields.push({ field, wireType, varint: null, bytes: null })
  }
  return fields
}

function firstVarint(fields: readonly ProtoField[], field: number): number | null {
  for (const entry of fields) {
    if (entry.field === field && entry.wireType === WIRE_VARINT) {
      return entry.varint
    }
  }
  return null
}

function firstBytes(fields: readonly ProtoField[], field: number): Uint8Array | null {
  for (const entry of fields) {
    if (entry.field === field && entry.wireType === WIRE_LENGTH_DELIMITED) {
      return entry.bytes
    }
  }
  return null
}

function allBytes(fields: readonly ProtoField[], field: number): Uint8Array[] {
  const found: Uint8Array[] = []
  for (const entry of fields) {
    // Narrowing on the payload itself instead of asserting it: a length-delimited field always
    // carries bytes here, and the compiler can see that without an `as`.
    if (entry.field === field && entry.wireType === WIRE_LENGTH_DELIMITED && entry.bytes) {
      found.push(entry.bytes)
    }
  }
  return found
}

function firstString(fields: readonly ProtoField[], field: number): string | null {
  const bytes = firstBytes(fields, field)
  return bytes ? decodeUtf8(bytes) : null
}

function decodeUtf8(bytes: Uint8Array): string {
  // Why a TextDecoder instead of Buffer: this module is imported by both the Electron main
  // process and vitest, and `TextDecoder` is the one UTF-8 API both have.
  return new TextDecoder().decode(bytes)
}

/** `repeated int32` in proto3 is packed by default; unpacked entries are tolerated too. */
export function readPackedVarints(bytes: Uint8Array): number[] {
  const values: number[] = []
  const cursor: Cursor = { offset: 0 }
  while (cursor.offset < bytes.length) {
    const value = readVarint(bytes, cursor)
    if (value === null) {
      break
    }
    values.push(value)
  }
  return values
}

export type DecodedModelUsage = {
  /** `ModelUsageStats.model`, the enum `exa.codeium_common_pb.Model`. */
  modelEnum: number | null
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  thinkingOutputTokens: number
  responseOutputTokens: number
  /** `ModelUsageStats.api_provider`, kept for diagnostics only. */
  apiProvider: number | null
}

export type DecodedGeneratorMetadata = {
  executionId: string | null
  /** `CortexStepGeneratorMetadata.step_indices`: the steps this one model call produced. */
  stepIndices: number[]
  modelEnum: number | null
  /** `ChatModelMetadata.response_model` (field 19), e.g. `gemini-4-neon`. */
  responseModel: string | null
  /** `ChatModelMetadata.model_display_name` (field 21), e.g. `Gemini 4 Neon (High)`. */
  modelDisplayName: string | null
  /** `ChatModelMetadata.custom_metadata`, including the `model_enum` placeholder name. */
  customMetadata: Record<string, string>
  /** `ChatModelMetadata.model_cost` (field 5), absent on every sampled generation. */
  modelCostUsd: number | null
  usage: DecodedModelUsage | null
}

const CHAT_MODEL = 1
const STEP_INDICES = 2
const EXECUTION_ID = 4
const CHAT_MODEL_MODEL = 3
const CHAT_MODEL_USAGE = 4
const CHAT_MODEL_MODEL_COST = 5
const CHAT_MODEL_RESPONSE_MODEL = 19
const CHAT_MODEL_CUSTOM_METADATA = 20
const CHAT_MODEL_DISPLAY_NAME = 21

const USAGE_MODEL = 1
const USAGE_INPUT_TOKENS = 2
const USAGE_OUTPUT_TOKENS = 3
const USAGE_CACHE_WRITE_TOKENS = 4
const USAGE_CACHE_READ_TOKENS = 5
const USAGE_API_PROVIDER = 6
const USAGE_THINKING_OUTPUT_TOKENS = 9
const USAGE_RESPONSE_OUTPUT_TOKENS = 10

function decodeModelUsage(bytes: Uint8Array): DecodedModelUsage {
  const fields = readProtoFields(bytes)
  return {
    modelEnum: firstVarint(fields, USAGE_MODEL),
    inputTokens: firstVarint(fields, USAGE_INPUT_TOKENS) ?? 0,
    outputTokens: firstVarint(fields, USAGE_OUTPUT_TOKENS) ?? 0,
    cacheWriteTokens: firstVarint(fields, USAGE_CACHE_WRITE_TOKENS) ?? 0,
    cacheReadTokens: firstVarint(fields, USAGE_CACHE_READ_TOKENS) ?? 0,
    thinkingOutputTokens: firstVarint(fields, USAGE_THINKING_OUTPUT_TOKENS) ?? 0,
    responseOutputTokens: firstVarint(fields, USAGE_RESPONSE_OUTPUT_TOKENS) ?? 0,
    apiProvider: firstVarint(fields, USAGE_API_PROVIDER)
  }
}

function decodeCustomMetadata(entries: readonly Uint8Array[]): Record<string, string> {
  const metadata: Record<string, string> = {}
  for (const entry of entries) {
    const fields = readProtoFields(entry)
    const key = firstString(fields, 1)
    const value = firstString(fields, 2)
    if (key && value !== null) {
      metadata[key] = value
    }
  }
  return metadata
}

/** `gen_metadata.data` → the one model call it describes, or `null` when not decodable. */
export function decodeGeneratorMetadata(bytes: Uint8Array): DecodedGeneratorMetadata | null {
  const fields = readProtoFields(bytes)
  if (fields.length === 0) {
    return null
  }
  const chatModelBytes = firstBytes(fields, CHAT_MODEL)
  const chatModel = chatModelBytes ? readProtoFields(chatModelBytes) : []
  const usageBytes = firstBytes(chatModel, CHAT_MODEL_USAGE)
  const stepIndicesBytes = firstBytes(fields, STEP_INDICES)
  const stepIndices = stepIndicesBytes ? readPackedVarints(stepIndicesBytes) : []
  for (const entry of fields) {
    if (entry.field === STEP_INDICES && entry.wireType === WIRE_VARINT && entry.varint !== null) {
      // Unpacked encoding of the same repeated field.
      stepIndices.push(entry.varint)
    }
  }
  return {
    executionId: firstString(fields, EXECUTION_ID),
    stepIndices,
    modelEnum: firstVarint(chatModel, CHAT_MODEL_MODEL),
    responseModel: firstString(chatModel, CHAT_MODEL_RESPONSE_MODEL),
    modelDisplayName: firstString(chatModel, CHAT_MODEL_DISPLAY_NAME),
    customMetadata: decodeCustomMetadata(allBytes(chatModel, CHAT_MODEL_CUSTOM_METADATA)),
    modelCostUsd: readFixed32Float(chatModelBytes, CHAT_MODEL_MODEL_COST),
    usage: usageBytes ? decodeModelUsage(usageBytes) : null
  }
}

/** Reads a `float` field's value out of the raw message bytes (`readProtoFields` skips it). */
function readFixed32Float(buffer: Uint8Array | null, wanted: number): number | null {
  if (!buffer) {
    return null
  }
  const cursor: Cursor = { offset: 0 }
  while (cursor.offset < buffer.length) {
    const key = readVarint(buffer, cursor)
    if (key === null) {
      return null
    }
    const field = Math.floor(key / 8)
    const wireType = key % 8
    if (field === wanted && wireType === WIRE_FIXED32) {
      if (cursor.offset + 4 > buffer.length) {
        return null
      }
      const view = new DataView(
        buffer.buffer,
        buffer.byteOffset + cursor.offset,
        4
      )
      const value = view.getFloat32(0, true)
      return Number.isFinite(value) && value >= 0 ? value : null
    }
    if (!skipField(buffer, cursor, wireType)) {
      return null
    }
  }
  return null
}

const STEP_CREATED_AT = 1
const STEP_COMPLETED_AT = 8
const STEP_STARTED_AT = 32

function decodeTimestamp(bytes: Uint8Array): string | null {
  const fields = readProtoFields(bytes)
  const seconds = firstVarint(fields, 1)
  if (seconds === null || seconds <= 0) {
    return null
  }
  const nanos = firstVarint(fields, 2) ?? 0
  return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000)).toISOString()
}

/**
 * `steps.metadata` → the step's wall clock, preferring `started_at` (when the model call this
 * step belongs to began), then `created_at`, then `completed_at`. `null` when the row has no
 * timestamp — never a fabricated one.
 */
export function decodeStepTimestamp(bytes: Uint8Array): string | null {
  const fields = readProtoFields(bytes)
  for (const field of [STEP_STARTED_AT, STEP_CREATED_AT, STEP_COMPLETED_AT]) {
    const timestamp = firstBytes(fields, field)
    if (timestamp) {
      const decoded = decodeTimestamp(timestamp)
      if (decoded) {
        return decoded
      }
    }
  }
  return null
}

const TRAJECTORY_WORKSPACE_URIS = 7

/** `trajectory_metadata_blob.data` → `workspace_uris`, the conversation's workspace. */
export function decodeTrajectoryWorkspaceUris(bytes: Uint8Array): string[] {
  const fields = readProtoFields(bytes)
  return allBytes(fields, TRAJECTORY_WORKSPACE_URIS)
    .map((entry) => decodeUtf8(entry))
    .filter((uri) => uri.length > 0)
}

/** Exposed for the decoder tests: both helpers are message-internal to the CLI's shapes. */
export const antigravityProtoTesting = { readFixed32Float, decodeTimestamp }

/**
 * The model row's key and label, from ids the CLI recorded — `response_model` (a serving id such
 * as `gemini-4-neon`), the `MODEL_PLACEHOLDER_*` name in `custom_metadata`, or the display name —
 * and never from a "closest" name in a price list. The `#n` form keeps the enum value when
 * nothing more specific was written, so the token row stays identified instead of silently
 * merging into "unknown".
 */
export function resolveAntigravityModelIdentity(decoded: {
  responseModel: string | null
  modelDisplayName: string | null
  customMetadata: Record<string, string>
  modelEnum: number | null
}): { modelKey: string | null; modelLabel: string | null } {
  const display = decoded.modelDisplayName?.trim() || null
  const key =
    decoded.responseModel?.trim() ||
    decoded.customMetadata.model_enum?.trim() ||
    display ||
    (decoded.modelEnum === null ? null : `model#${decoded.modelEnum}`)
  return { modelKey: key, modelLabel: key === null ? null : (display ?? key) }
}
