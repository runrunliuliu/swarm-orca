/**
 * Builders for **synthetic** Antigravity conversation databases.
 *
 * Nothing here is a slice of a real conversation: every number is invented by the test that
 * calls these helpers, and the only thing this file knows about the CLI is the wire shape it
 * documents below (which was read out of the installed binary's embedded proto descriptors —
 * see `../antigravity-usage-proto.ts` for the field-by-field evidence).
 *
 * The shapes written here, smallest message first:
 *
 * ```text
 * Timestamp          { 1 seconds, 2 nanos }
 * ModelUsageStats    { 1 model(enum), 2 input, 3 output, 4 cache_write, 5 cache_read,
 *                      6 api_provider, 9 thinking_output, 10 response_output }
 * ChatModelMetadata  { 3 model(enum), 4 usage(ModelUsageStats), 5 model_cost(float),
 *                      19 response_model(string), 20 custom_metadata(map<string,string>),
 *                      21 model_display_name(string) }
 * CortexStepGeneratorMetadata
 *                    { 1 chat_model(ChatModelMetadata), 2 step_indices(packed int32),
 *                      4 execution_id(string) }   <- one row of `gen_metadata.data`
 * CortexStepMetadata { 1 created_at, 8 completed_at, 32 started_at }  <- `steps.metadata`
 * CortexTrajectoryMetadata
 *                    { 7 workspace_uris(repeated string) }  <- `trajectory_metadata_blob.data`
 * ```
 *
 * Imported only by tests; no production module reads it.
 */
import Database from '../../sqlite/sync-database'

// ---------------------------------------------------------------- protobuf wire writing

function varint(value: number): number[] {
  const bytes: number[] = []
  let remaining = value
  while (remaining > 0x7f) {
    bytes.push((remaining % 0x80) | 0x80)
    remaining = Math.floor(remaining / 0x80)
  }
  bytes.push(remaining)
  return bytes
}

function tag(field: number, wireType: number): number[] {
  return varint(field * 8 + wireType)
}

export function protoVarint(field: number, value: number): number[] {
  return [...tag(field, 0), ...varint(value)]
}

export function protoBytes(field: number, bytes: readonly number[]): number[] {
  return [...tag(field, 2), ...varint(bytes.length), ...bytes]
}

export function protoString(field: number, value: string): number[] {
  return protoBytes(field, [...new TextEncoder().encode(value)])
}

export function protoFixed32Float(field: number, value: number): number[] {
  const buffer = new ArrayBuffer(4)
  new DataView(buffer).setFloat32(0, value, true)
  return [...tag(field, 5), ...new Uint8Array(buffer)]
}

export function protoPackedVarints(field: number, values: readonly number[]): number[] {
  return protoBytes(field, values.flatMap((value) => varint(value)))
}

export function toBytes(values: readonly number[]): Uint8Array {
  return Uint8Array.from(values)
}

// ---------------------------------------------------------------- message builders

export type UsageStatsSpec = {
  modelEnum?: number
  inputTokens: number
  outputTokens: number
  cacheWriteTokens?: number
  cacheReadTokens?: number
  thinkingOutputTokens?: number
  responseOutputTokens?: number
  apiProvider?: number
}

/** `exa.codeium_common_pb.ModelUsageStats`. */
export function buildUsageStats(spec: UsageStatsSpec): number[] {
  const bytes: number[] = []
  if (spec.modelEnum !== undefined) {
    bytes.push(...protoVarint(1, spec.modelEnum))
  }
  bytes.push(...protoVarint(2, spec.inputTokens))
  bytes.push(...protoVarint(3, spec.outputTokens))
  if (spec.cacheWriteTokens !== undefined) {
    bytes.push(...protoVarint(4, spec.cacheWriteTokens))
  }
  if (spec.cacheReadTokens !== undefined) {
    bytes.push(...protoVarint(5, spec.cacheReadTokens))
  }
  if (spec.apiProvider !== undefined) {
    bytes.push(...protoVarint(6, spec.apiProvider))
  }
  if (spec.thinkingOutputTokens !== undefined) {
    bytes.push(...protoVarint(9, spec.thinkingOutputTokens))
  }
  if (spec.responseOutputTokens !== undefined) {
    bytes.push(...protoVarint(10, spec.responseOutputTokens))
  }
  return bytes
}

export type ChatModelSpec = {
  usage: UsageStatsSpec
  responseModel?: string
  modelDisplayName?: string
  customMetadata?: Record<string, string>
  /** `model_cost` — real CLI rows had none, so tests set it only to exercise the priced path. */
  modelCostUsd?: number
}

/** `exa.cortex_pb.ChatModelMetadata`. */
export function buildChatModelMetadata(spec: ChatModelSpec): number[] {
  const bytes: number[] = []
  if (spec.usage.modelEnum !== undefined) {
    bytes.push(...protoVarint(3, spec.usage.modelEnum))
  }
  bytes.push(...protoBytes(4, buildUsageStats(spec.usage)))
  if (spec.modelCostUsd !== undefined) {
    bytes.push(...protoFixed32Float(5, spec.modelCostUsd))
  }
  if (spec.responseModel !== undefined) {
    bytes.push(...protoString(19, spec.responseModel))
  }
  for (const [key, value] of Object.entries(spec.customMetadata ?? {})) {
    bytes.push(...protoBytes(20, [...protoString(1, key), ...protoString(2, value)]))
  }
  if (spec.modelDisplayName !== undefined) {
    bytes.push(...protoString(21, spec.modelDisplayName))
  }
  return bytes
}

export type GeneratorMetadataSpec = {
  chatModel: ChatModelSpec
  stepIndices?: readonly number[]
  executionId?: string
}

/** `exa.cortex_pb.CortexStepGeneratorMetadata` — one `gen_metadata` row. */
export function buildGeneratorMetadata(spec: GeneratorMetadataSpec): Uint8Array {
  const bytes: number[] = []
  bytes.push(...protoBytes(1, buildChatModelMetadata(spec.chatModel)))
  if (spec.stepIndices && spec.stepIndices.length > 0) {
    bytes.push(...protoPackedVarints(2, spec.stepIndices))
  }
  if (spec.executionId !== undefined) {
    bytes.push(...protoString(4, spec.executionId))
  }
  return toBytes(bytes)
}

function timestampMessage(iso: string): number[] {
  const millis = new Date(iso).getTime()
  const seconds = Math.floor(millis / 1000)
  const nanos = (millis - seconds * 1000) * 1_000_000
  return [...protoVarint(1, seconds), ...protoVarint(2, nanos)]
}

/** `exa.cortex_pb.CortexStepMetadata`, carrying only the wall clock. */
export function buildStepMetadata(startedAt: string): Uint8Array {
  return toBytes([...protoBytes(32, timestampMessage(startedAt))])
}

/** `exa.cortex_pb.CortexTrajectoryMetadata`, carrying only `workspace_uris`. */
export function buildTrajectoryMetadata(workspaceUris: readonly string[]): Uint8Array {
  const bytes: number[] = []
  for (const uri of workspaceUris) {
    bytes.push(...protoString(7, uri))
  }
  return toBytes(bytes)
}

// ---------------------------------------------------------------- database writing

export type ConversationGenerationSpec = {
  index: number
  usage: UsageStatsSpec
  stepIndex: number
  startedAt: string
  responseModel?: string
  modelDisplayName?: string
  customMetadata?: Record<string, string>
  modelCostUsd?: number
  executionId?: string
}

export type ConversationDatabaseSpec = {
  workspaceUris: readonly string[]
  generations: readonly ConversationGenerationSpec[]
  /** Extra `steps` rows with no generation, so `step_count` never equals the token count. */
  fillerSteps?: number
  /** Omit the trajectory blob to exercise the `conversation_summaries.db` fallback. */
  omitTrajectoryMetadata?: boolean
}

/**
 * Writes one `<conversationId>.db` with the three tables this source reads (plus an empty
 * `trajectory_meta`, so the schema looks like the CLI's) and returns the path.
 */
export function writeAntigravityConversationDatabase(
  dbPath: string,
  spec: ConversationDatabaseSpec
): string {
  const db = new Database(dbPath)
  try {
    // Dropped first so a test can rewrite one database (append a generation, fill in a
    // half-written row) the way the CLI does, instead of writing to a second path.
    db.exec(`
      drop table if exists trajectory_meta;
      drop table if exists steps;
      drop table if exists gen_metadata;
      drop table if exists trajectory_metadata_blob;
      create table trajectory_meta (
        trajectory_id text,
        cascade_id text,
        trajectory_type integer,
        source integer,
        primary key (trajectory_id)
      );
      create table steps (
        idx integer,
        step_type integer not null default 0,
        status integer not null default 0,
        metadata blob,
        step_payload blob,
        primary key (idx)
      );
      create table gen_metadata (
        idx integer,
        data blob,
        size integer not null default 0,
        primary key (idx)
      );
      create table trajectory_metadata_blob (
        id text default "main",
        data blob,
        primary key (id)
      );
    `)
    const insertStep = db.prepare('insert into steps (idx, step_type, status, metadata) values (?, 15, 3, ?)')
    for (const generation of spec.generations) {
      insertStep.run(generation.stepIndex, buildStepMetadata(generation.startedAt))
    }
    for (let index = 0; index < (spec.fillerSteps ?? 0); index++) {
      insertStep.run(10_000 + index, null)
    }
    const insertGeneration = db.prepare(
      'insert into gen_metadata (idx, data, size) values (?, ?, ?)'
    )
    for (const generation of spec.generations) {
      const data = buildGeneratorMetadata({
        chatModel: {
          usage: generation.usage,
          responseModel: generation.responseModel,
          modelDisplayName: generation.modelDisplayName,
          customMetadata: generation.customMetadata,
          modelCostUsd: generation.modelCostUsd
        },
        stepIndices: [generation.stepIndex],
        executionId: generation.executionId
      })
      insertGeneration.run(generation.index, data, data.length)
    }
    if (!spec.omitTrajectoryMetadata) {
      db.prepare('insert into trajectory_metadata_blob (id, data) values (?, ?)').run(
        'main',
        buildTrajectoryMetadata(spec.workspaceUris)
      )
    }
  } finally {
    db.close()
  }
  return dbPath
}

export type ConversationSummarySpec = {
  conversationId: string
  workspaceUris: readonly string[]
  stepCount?: number
}

/** `<data root>/conversation_summaries.db`, the fallback source for a conversation's workspace. */
export function writeAntigravityConversationSummariesDatabase(
  dbPath: string,
  summaries: readonly ConversationSummarySpec[]
): string {
  const db = new Database(dbPath)
  try {
    db.exec(`
      drop table if exists conversation_summaries;
      create table conversation_summaries (
        conversation_id text primary key,
        title text,
        step_count integer,
        last_modified_time text,
        workspace_uris text,
        project_id text,
        parent_conversation_id text,
        battle_id text
      );
    `)
    const insert = db.prepare(
      'insert into conversation_summaries (conversation_id, workspace_uris, step_count) values (?, ?, ?)'
    )
    for (const summary of summaries) {
      insert.run(summary.conversationId, JSON.stringify(summary.workspaceUris), summary.stepCount ?? 0)
    }
  } finally {
    db.close()
  }
  return dbPath
}
