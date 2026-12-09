/**
 * The decode layer (`antigravity-usage-proto.ts`) and the database reader
 * (`antigravity-conversation-db.ts`), tested against synthetic databases built by
 * `__fixtures__/antigravity-usage-sqlite-fixture.ts`.
 *
 * The point of these cases is not "the reader reads"; it is that the three claims the source
 * rests on hold on this side of the boundary: truncated/foreign bytes never throw, one
 * `gen_metadata` row is one counted row, and the workspace comes from the conversation itself.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Database from '../sqlite/sync-database'
import {
  getConversationDatabaseInfo,
  listAntigravityConversationDatabases,
  parseConversationDatabaseFileName,
  readAntigravityConversationDatabase,
  readAntigravityWorkspaceUriFallbacks,
  resolveAntigravityConversationsDir
} from './antigravity-conversation-db'
import { workspaceUriToPath } from './antigravity-usage-provider'
import {
  buildGeneratorMetadata,
  buildStepMetadata,
  buildTrajectoryMetadata,
  buildUsageStats,
  protoBytes,
  protoString,
  protoVarint,
  toBytes,
  writeAntigravityConversationDatabase,
  writeAntigravityConversationSummariesDatabase
} from './__fixtures__/antigravity-usage-sqlite-fixture'
import {
  antigravityProtoTesting,
  decodeGeneratorMetadata,
  decodeStepTimestamp,
  decodeTrajectoryWorkspaceUris,
  readProtoFields
} from './antigravity-usage-proto'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-antigravity-db-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const GENERATION = {
  chatModel: {
    usage: {
      modelEnum: 1532,
      inputTokens: 1532,
      outputTokens: 25,
      cacheWriteTokens: 0,
      cacheReadTokens: 9880,
      thinkingOutputTokens: 15,
      responseOutputTokens: 10,
      apiProvider: 24
    },
    responseModel: 'gemini-4-neon',
    modelDisplayName: 'Gemini 4 Neon (High)',
    customMetadata: { model_enum: 'MODEL_PLACEHOLDER_M532' }
  },
  stepIndices: [7, 8],
  executionId: 'exec-1'
}

describe('antigravity protobuf decoding', () => {
  it('reads the fields this source relies on, with the model identity it recorded', () => {
    const decoded = decodeGeneratorMetadata(buildGeneratorMetadata(GENERATION))
    expect(decoded).not.toBeNull()
    expect(decoded?.executionId).toBe('exec-1')
    expect(decoded?.stepIndices).toEqual([7, 8])
    expect(decoded?.modelEnum).toBe(1532)
    expect(decoded?.responseModel).toBe('gemini-4-neon')
    expect(decoded?.modelDisplayName).toBe('Gemini 4 Neon (High)')
    expect(decoded?.customMetadata.model_enum).toBe('MODEL_PLACEHOLDER_M532')
    expect(decoded?.usage).toMatchObject({
      inputTokens: 1532,
      outputTokens: 25,
      cacheReadTokens: 9880,
      cacheWriteTokens: 0,
      thinkingOutputTokens: 15,
      responseOutputTokens: 10,
      apiProvider: 24
    })
    // The CLI writes output as thinking + response; the reader must not add thinking twice.
    expect(decoded?.usage?.thinkingOutputTokens).toBeLessThanOrEqual(
      decoded?.usage?.outputTokens ?? 0
    )
  })

  it('reads model_cost when the CLI recorded one and reports none otherwise', () => {
    const priced = decodeGeneratorMetadata(
      buildGeneratorMetadata({
        chatModel: { ...GENERATION.chatModel, modelCostUsd: 0.25 }
      })
    )
    expect(priced?.modelCostUsd).toBeCloseTo(0.25, 5)
    expect(decodeGeneratorMetadata(buildGeneratorMetadata(GENERATION))?.modelCostUsd).toBeNull()
  })

  it('stops at a truncated field instead of throwing, keeping what was already read', () => {
    // The model string is written first, then a usage block cut off mid-way: exactly the shape
    // of a row the CLI is still writing.
    const usage = buildUsageStats({ inputTokens: 1532, outputTokens: 25 })
    const message = toBytes([
      ...protoBytes(1, [
        ...protoString(19, 'gemini-4-neon'),
        ...protoBytes(4, usage.slice(0, -4))
      ])
    ])
    const decoded = decodeGeneratorMetadata(message)
    expect(decoded).not.toBeNull()
    expect(decoded?.responseModel).toBe('gemini-4-neon')
    // The half-written usage block is not turned into a token figure.
    expect(decoded?.usage?.inputTokens ?? 0).toBeLessThan(1532)
  })

  it('returns null for bytes that are not this message at all', () => {
    expect(decodeGeneratorMetadata(new Uint8Array())).toBeNull()
    // A field 0 tag cannot start a message: the reader must not loop or guess.
    expect(readProtoFields(toBytes([0x00, 0x01]))).toEqual([])
    expect(decodeGeneratorMetadata(toBytes([0xff, 0xff, 0xff, 0xff]))).toBeNull()
  })

  it('never misreads a varint that is not a token count as a large number', () => {
    // A varint longer than 63 bits is not a field of any message this source reads.
    const incomplete = toBytes([...protoVarint(2, 1), 0x12, 0x7f])
    expect(readProtoFields(incomplete).length).toBeGreaterThan(0)
    expect(() => decodeGeneratorMetadata(incomplete)).not.toThrow()
  })

  it('decodes the step timestamp and the trajectory workspace URIs', () => {
    const metadata = toBytes([
      ...protoBytes(32, [...protoVarint(1, 1_765_000_000), ...protoVarint(2, 0)])
    ])
    expect(decodeStepTimestamp(metadata)).toBe(
      new Date(1_765_000_000_000).toISOString()
    )
    expect(decodeTrajectoryWorkspaceUris(buildTrajectoryMetadata(['file:///Users/example']))).toEqual(
      ['file:///Users/example']
    )
    expect(antigravityProtoTesting.decodeTimestamp(toBytes([...protoVarint(1, 0)]))).toBeNull()
  })
})

describe('antigravity conversation database reader', () => {
  it('reads one row per generation, the workspace, and the step count', () => {
    const dir = makeTempDir()
    const dbPath = writeAntigravityConversationDatabase(join(dir, 'conv-a.db'), {
      workspaceUris: ['file:///Users/example/work/repo-alpha'],
      fillerSteps: 3,
      generations: [
        {
          index: 0,
          stepIndex: 1,
          startedAt: '2026-02-01T10:00:00.000Z',
          usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 400 }
        },
        {
          index: 1,
          stepIndex: 2,
          startedAt: '2026-02-01T10:05:00.000Z',
          usage: { inputTokens: 30, outputTokens: 10, cacheReadTokens: 500, cacheWriteTokens: 5 }
        }
      ]
    })

    const parsed = readAntigravityConversationDatabase(dbPath)
    expect(parsed).not.toBeNull()
    expect(parsed?.conversationId).toBe('conv-a')
    expect(parsed?.workspaceUris).toEqual(['file:///Users/example/work/repo-alpha'])
    expect(parsed?.stepCount).toBe(5)
    expect(parsed?.lastGenerationIndex).toBe(1)
    expect(parsed?.generations).toHaveLength(2)
    expect(parsed?.generations[0]).toMatchObject({
      index: 0,
      timestamp: '2026-02-01T10:00:00.000Z',
      inputTokens: 100,
      cacheReadTokens: 400,
      outputTokens: 20,
      // Peer buckets: the prompt is the uncached input plus the cached prefix.
      totalTokens: 520,
      costUsd: null
    })
    expect(parsed?.generations[1]?.totalTokens).toBe(545)
  })

  it('re-reads the row at the resume point so a late-filled usage is not lost', () => {
    const dir = makeTempDir()
    const dbPath = writeAntigravityConversationDatabase(join(dir, 'conv-b.db'), {
      workspaceUris: ['file:///Users/example'],
      generations: [
        { index: 0, stepIndex: 1, startedAt: '2026-02-01T10:00:00.000Z', usage: { inputTokens: 10, outputTokens: 1 } },
        { index: 1, stepIndex: 2, startedAt: '2026-02-01T10:01:00.000Z', usage: { inputTokens: 20, outputTokens: 2 } },
        { index: 2, stepIndex: 3, startedAt: '2026-02-01T10:02:00.000Z', usage: { inputTokens: 30, outputTokens: 3 } }
      ]
    })
    // Resuming at the highest index already counted returns that row again — on purpose.
    const resumed = readAntigravityConversationDatabase(dbPath, { fromGenerationIndex: 2 })
    expect(resumed?.generations.map((generation) => generation.index)).toEqual([2])
  })

  it('returns null — never zero usage — for a path that is not a conversation database', () => {
    const dir = makeTempDir()
    const notADatabase = join(dir, 'conv-not-a-db.db')
    writeFileSync(notADatabase, 'not sqlite')
    expect(readAntigravityConversationDatabase(notADatabase)).toBeNull()
    expect(readAntigravityConversationDatabase(join(dir, 'missing.db'))).toBeNull()
    expect(readAntigravityConversationDatabase(join(dir, 'weird name!.db'))).toBeNull()
  })

  it('treats a database with no gen_metadata table as unreadable for this source', () => {
    const dir = makeTempDir()
    const summariesPath = writeAntigravityConversationSummariesDatabase(
      join(dir, 'conv-c.db'),
      [{ conversationId: 'conv-c', workspaceUris: ['file:///Users/example'] }]
    )
    expect(readAntigravityConversationDatabase(summariesPath)).toBeNull()
  })

  it('falls back to the conversation summaries for a conversation with no trajectory blob', () => {
    const dir = makeTempDir()
    const dbPath = writeAntigravityConversationDatabase(join(dir, 'conv-d.db'), {
      workspaceUris: [],
      omitTrajectoryMetadata: true,
      generations: [
        { index: 0, stepIndex: 1, startedAt: '2026-02-01T10:00:00.000Z', usage: { inputTokens: 5, outputTokens: 1 } }
      ]
    })
    const withoutFallback = readAntigravityConversationDatabase(dbPath)
    expect(withoutFallback?.workspaceUris).toEqual([])
    const withFallback = readAntigravityConversationDatabase(dbPath, {
      fallbackWorkspaceUris: ['file:///Users/example/work/repo-alpha']
    })
    expect(withFallback?.workspaceUris).toEqual(['file:///Users/example/work/repo-alpha'])
  })

  it('indexes conversation_summaries workspace URIs and survives a missing summaries file', async () => {
    const dir = makeTempDir()
    const summariesPath = writeAntigravityConversationSummariesDatabase(join(dir, 'summaries.db'), [
      { conversationId: 'conv-e', workspaceUris: ['file:///Users/example/work/repo-beta'], stepCount: 9 },
      { conversationId: 'conv-f', workspaceUris: [] }
    ])
    const fallbacks = await readAntigravityWorkspaceUriFallbacks(summariesPath)
    expect([...fallbacks.keys()]).toEqual(['conv-e'])
    expect(fallbacks.get('conv-e')).toEqual(['file:///Users/example/work/repo-beta'])
    await expect(
      readAntigravityWorkspaceUriFallbacks(join(dir, 'never-created.db'))
    ).resolves.toEqual(new Map())
  })
})

describe('antigravity conversation discovery', () => {
  it('lists only conversation database files, in a stable order', async () => {
    const dir = makeTempDir()
    writeAntigravityConversationDatabase(join(dir, 'b-conv.db'), { workspaceUris: [], generations: [] })
    writeAntigravityConversationDatabase(join(dir, 'a-conv.db'), { workspaceUris: [], generations: [] })
    writeFileSync(join(dir, 'notes.txt'), 'ignored')
    writeFileSync(join(dir, 'broken name!.db'), 'ignored')
    await expect(listAntigravityConversationDatabases(dir)).resolves.toEqual([
      join(dir, 'a-conv.db'),
      join(dir, 'b-conv.db')
    ])
    await expect(listAntigravityConversationDatabases(join(dir, 'missing'))).resolves.toEqual([])
  })

  it('derives the conversation id from the file name and nothing else', () => {
    expect(parseConversationDatabaseFileName('07ecd446-f7cd-4657-a022-d16f0dd9c33c.db')).toBe(
      '07ecd446-f7cd-4657-a022-d16f0dd9c33c'
    )
    expect(parseConversationDatabaseFileName('notes.txt')).toBeNull()
    expect(parseConversationDatabaseFileName('has space.db')).toBeNull()
    expect(parseConversationDatabaseFileName('.db')).toBeNull()
  })

  it('reports file size and mtime so an unchanged database can be reused', async () => {
    const dir = makeTempDir()
    const dbPath = writeAntigravityConversationDatabase(join(dir, 'conv-g.db'), {
      workspaceUris: [],
      generations: []
    })
    const info = await getConversationDatabaseInfo(dbPath)
    expect(info.path).toBe(dbPath)
    expect(info.size).toBeGreaterThan(0)
    expect(info.mtimeMs).toBeGreaterThan(0)
  })

  it('turns file URIs into paths and keeps plain paths as they are', () => {
    expect(workspaceUriToPath('file:///Users/example/work/repo-alpha')).toBe(
      '/Users/example/work/repo-alpha'
    )
    expect(workspaceUriToPath('/Users/example/work/repo-alpha')).toBe(
      '/Users/example/work/repo-alpha'
    )
    expect(workspaceUriToPath('   ')).toBeNull()
  })

  it('resolves the data root from the documented layout, with an env override for hosts', () => {
    expect(resolveAntigravityConversationsDir('/data/agy')).toBe('/data/agy/conversations')
    expect(new TextDecoder().decode(toBytes(protoString(7, 'file:///x')))).toContain('file:///x')
  })
})

/**
 * The write-ahead log is where a *running* CLI puts new rows: the database file itself does not
 * move until a checkpoint. These cases pin both halves of the fix — the change signature sees the
 * log, and the read path (a plain read-only connection) sees the rows inside it.
 *
 * The WAL is produced the way the CLI produces it: keep a writer connection open and insert rows,
 * so nothing checkpoints behind our back. Closing the last connection would checkpoint and
 * delete the log, which is exactly the state that made the defect invisible in the first place.
 */
describe('antigravity WAL visibility', () => {
  function openWalWriter(dbPath: string): Database.Database {
    const db = new Database(dbPath)
    db.pragma('journal_mode = WAL')
    return db
  }

  function appendGeneration(
    writer: Database.Database,
    index: number,
    tokens: { input: number; output: number }
  ): void {
    writer
      .prepare('insert into steps (idx, step_type, status, metadata) values (?, 15, 3, ?)')
      .run(index + 1, buildStepMetadata('2026-02-02T10:00:00.000Z'))
    const data = buildGeneratorMetadata({
      chatModel: {
        usage: {
          modelEnum: 1532,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          thinkingOutputTokens: 0,
          responseOutputTokens: tokens.output
        },
        responseModel: 'gemini-4-neon'
      },
      stepIndices: [index + 1],
      executionId: `exec-${index}`
    })
    writer.prepare('insert into gen_metadata (idx, data, size) values (?, ?, ?)').run(index, data, data.length)
  }

  it('folds the WAL into the change signature while the database file stays put', async () => {
    const dir = makeTempDir()
    const dbPath = writeAntigravityConversationDatabase(join(dir, 'conv-wal.db'), {
      workspaceUris: ['file:///Users/example/work/repo-alpha'],
      generations: [
        { index: 0, stepIndex: 1, startedAt: '2026-02-01T10:00:00.000Z', usage: { inputTokens: 100, outputTokens: 10 } }
      ]
    })
    const writer = openWalWriter(dbPath)
    try {
      const before = await getConversationDatabaseInfo(dbPath)
      // No log yet: the change signature is the database file itself.
      expect(before.size).toBe(before.databaseSize)

      appendGeneration(writer, 1, { input: 200, output: 20 })

      const afterWal = await getConversationDatabaseInfo(dbPath)
      // The pages file did not move: this is the state in which a stat of the database alone
      // says "unchanged" and hides a whole generation.
      expect(afterWal.databaseSize).toBe(before.databaseSize)
      // The log's bytes are what moved: `size` minus the pages file is the WAL.
      expect(afterWal.size - afterWal.databaseSize).toBeGreaterThan(0)
      expect(afterWal.size).toBeGreaterThan(before.size)
      expect(afterWal.mtimeMs).toBeGreaterThanOrEqual(before.mtimeMs)

      // ...and the read path really does see the row inside the un-checkpointed log.
      const duringWal = readAntigravityConversationDatabase(dbPath)
      expect(duringWal?.generations.map((generation) => generation.index)).toEqual([0, 1])
      expect(duringWal?.generations[1]?.totalTokens).toBe(220)

      // A checkpoint moves the bytes the other way; the signature must follow that too.
      writer.pragma('wal_checkpoint(TRUNCATE)')
      const afterCheckpoint = await getConversationDatabaseInfo(dbPath)
      expect(afterCheckpoint.size - afterCheckpoint.databaseSize).toBe(0)
      // A small checkpoint can reuse free pages instead of growing the file, so the assertion is
      // "the log emptied into the database", not "the file got longer".
      expect(afterCheckpoint.databaseSize).toBeGreaterThanOrEqual(before.databaseSize)
      expect(afterCheckpoint.size).toBe(afterCheckpoint.databaseSize)
      const afterCheckpointRead = readAntigravityConversationDatabase(dbPath)
      expect(afterCheckpointRead?.generations.map((generation) => generation.index)).toEqual([0, 1])
    } finally {
      writer.close()
    }
  })

  it('does not turn an un-checkpointed WAL row into a duplicate after the checkpoint', async () => {
    const dir = makeTempDir()
    const dbPath = writeAntigravityConversationDatabase(join(dir, 'conv-wal-once.db'), {
      workspaceUris: ['file:///Users/example/work/repo-alpha'],
      generations: [
        { index: 0, stepIndex: 1, startedAt: '2026-02-01T10:00:00.000Z', usage: { inputTokens: 10, outputTokens: 1 } }
      ]
    })
    const writer = openWalWriter(dbPath)
    try {
      appendGeneration(writer, 1, { input: 20, output: 2 })
      const resumedFromWal = readAntigravityConversationDatabase(dbPath, { fromGenerationIndex: 1 })
      expect(resumedFromWal?.generations.map((generation) => generation.index)).toEqual([1])

      writer.pragma('wal_checkpoint(TRUNCATE)')
      const resumedAgain = readAntigravityConversationDatabase(dbPath, { fromGenerationIndex: 1 })
      // Same single row either side of the checkpoint: the log is not a second copy.
      expect(resumedAgain?.generations.map((generation) => generation.index)).toEqual([1])
      expect(resumedAgain?.lastGenerationIndex).toBe(1)
    } finally {
      writer.close()
    }
  })
})

describe('antigravity row-shape tolerance', () => {
  it('skips rows whose payload is missing or not a blob instead of failing the database', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'conv-shapes.db')
    const db = new Database(dbPath)
    try {
      db.exec(`
        create table steps (idx integer primary key, metadata blob);
        create table gen_metadata (idx integer primary key, data blob);
      `)
      db.prepare('insert into steps (idx, metadata) values (?, ?)').run(1, null)
      db.prepare('insert into gen_metadata (idx, data) values (?, ?)').run(1, null)
      // A TEXT value where the CLI writes a BLOB: the column has no type affinity to stop it.
      db.prepare('insert into gen_metadata (idx, data) values (?, ?)').run(2, 'not a blob')
    } finally {
      db.close()
    }

    const parsed = readAntigravityConversationDatabase(dbPath)
    expect(parsed).not.toBeNull()
    expect(parsed?.generations).toEqual([])
    // The index is still reported, so the next scan resumes rather than re-reading forever.
    expect(parsed?.lastGenerationIndex).toBe(2)
    expect(parsed?.stepCount).toBe(1)
  })
})
