import type { OrchestrationFleetWorker } from '../../../shared/orchestration-fleet-projection'

/**
 * Consumer-side shapes for the native orchestration reads the Runs view uses (D6, #141).
 *
 * The server stays the authority: these types only describe the fields this view reads, and a field
 * that is absent stays absent (never defaulted to zero). Main-process row types are not imported into
 * the renderer on purpose — the renderer must not be able to start believing in a column the wire
 * projection strips.
 */

export type RunCatalogueRow = {
  id: string
  objective: string
  coordinator_handle?: string | null
  created_at?: string
  updated_at?: string
  /** Present on single-Run receipts only; `runList` deliberately omits it (D3 note). */
  boardEnabled?: boolean
}

export type RunListWire = {
  runs: RunCatalogueRow[]
  nextCursor?: string | null
}

/**
 * One `workerList` row: the durable Dispatch/resource fields plus the fleet `projection` the same
 * response carries. The handle lives on the row (the projection deliberately omits internal
 * columns), and every status/liveness fact comes from `projection`.
 */
export type WorkerListRowWire = {
  dispatchId: string
  taskId: string
  runId: string
  workerState: string
  dispatchStatus: string
  agentTerminalHandle: string | null
  terminalState: string | null
  resource: { id: string; releaseState: string } | { state: string } | null
  projection: OrchestrationFleetWorker
}

export type WorkerListWire = {
  workers: WorkerListRowWire[]
  counts?: Record<string, number>
  page?: { limit: number; total: number; hasMore: boolean; nextCursor: string | null }
}

export type BoardPostMetadataWire = {
  postId: string
  runId: string
  seq: number
  authorDispatchId: string
  authorTerminalId: string
  title: string
  tags: string[]
  bodyBytes: number
  createdAt: string
}

export type BoardPostDetailWire = BoardPostMetadataWire & { body: string }

export type BoardCountsWire = {
  postCount: number
  bodyBytesTotal: number
  accessCount: number
  accessBytesTotal: number
  revision: number
  closedAt: string | null
}

export type BoardAccessDescriptorWire = {
  accessId: string
  runId: string
  seq: number
  readerDispatchId: string
  readerTerminalId: string
  operation: 'list' | 'read'
  returnedIds: string[]
  responseBytes: number
  createdAt: string
}

export type BoardInspectWire = {
  counts: BoardCountsWire
  page: {
    posts: BoardPostMetadataWire[]
    nextSince: number
    hasMore: boolean
    highWater: number
  }
  post?: BoardPostDetailWire
  accesses?: {
    accesses: BoardAccessDescriptorWire[]
    nextCursor: number
    hasMore: boolean
  }
}
