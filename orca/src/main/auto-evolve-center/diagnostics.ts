import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync
} from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type {
  AutoEvolveCenterDiagnosticsContext,
  AutoEvolveCenterDiagnosticsTrigger,
  AutoEvolveCenterPerfReport
} from '../../shared/auto-evolve-center-types'

export const AUTO_EVOLVE_CENTER_DIAGNOSTICS_FILENAME = 'auto-evolve-center.ndjson'
export const AUTO_EVOLVE_CENTER_SIDECAR_DIRNAME = 'auto-evolve-center'
const MAX_DIAGNOSTICS_BYTES = 5 * 1024 * 1024
const MAX_SIDECAR_BYTES = 256 * 1024
const MAX_SIDECAR_LINES = 200
const PRIVATE_DIRECTORY_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/
const TRIGGERS = [
  'manual-refresh',
  'visibility-refresh',
  'feed-poll',
  'page-action',
  'tick-log',
  'expand-filter',
  'background-poll'
] as const satisfies readonly AutoEvolveCenterDiagnosticsTrigger[]

const ContextSchema = z
  .object({
    requestId: z.string().regex(REQUEST_ID_PATTERN),
    trigger: z.enum(TRIGGERS)
  })
  .strict()

const PerfReportSchema = ContextSchema.extend({
  action: z.string().min(1).max(64).optional(),
  clickToIpcMs: z.number().finite().min(0).max(600_000).optional(),
  ipcMs: z.number().finite().min(0).max(600_000).optional(),
  clickToFeedbackMs: z.number().finite().min(0).max(600_000).optional(),
  outcome: z.enum(['ok', 'error', 'unconfigured', 'coalesced']).optional()
}).strict()

const SidecarRecordSchema = z.record(z.string(), z.unknown())

export function parseAutoEvolveCenterDiagnosticsContext(
  value: unknown
): AutoEvolveCenterDiagnosticsContext | null {
  const parsed = ContextSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function parseAutoEvolveCenterPerfReport(value: unknown): AutoEvolveCenterPerfReport | null {
  const parsed = PerfReportSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function autoEvolveCenterDiagnosticsPath(userDataDir: string): string {
  return path.join(userDataDir, 'logs', AUTO_EVOLVE_CENTER_DIAGNOSTICS_FILENAME)
}

export function autoEvolveCenterSidecarPath(userDataDir: string, requestId: string): string {
  return path.join(userDataDir, 'logs', AUTO_EVOLVE_CENTER_SIDECAR_DIRNAME, `${requestId}.ndjson`)
}

function ensureDiagnosticsDirectory(filePath: string): void {
  const directory = path.dirname(filePath)
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  try {
    chmodSync(directory, PRIVATE_DIRECTORY_MODE)
  } catch {
    /* best effort */
  }
}

function rotateIfNeeded(filePath: string, lineBytes: number): void {
  if (!existsSync(filePath)) {
    return
  }
  try {
    const size = statSync(filePath).size
    if (size + lineBytes <= MAX_DIAGNOSTICS_BYTES) {
      return
    }
    const rotated = `${filePath}.1`
    if (existsSync(rotated)) {
      unlinkSync(rotated)
    }
    renameSync(filePath, rotated)
  } catch {
    /* best effort — a failed rotation must not break the request path */
  }
}

/** Append one JSON record to the main-owned NDJSON sink. Never throws: latency
 *  diagnostics are observability, not part of the business contract. */
export function appendAutoEvolveCenterDiagnostic(
  userDataDir: string,
  record: Record<string, unknown>
): void {
  try {
    const filePath = autoEvolveCenterDiagnosticsPath(userDataDir)
    ensureDiagnosticsDirectory(filePath)
    const line = `${JSON.stringify({ ...record, at: Date.now() })}\n`
    rotateIfNeeded(filePath, Buffer.byteLength(line, 'utf8'))
    appendFileSync(filePath, line, { encoding: 'utf8', mode: PRIVATE_FILE_MODE })
  } catch {
    /* best effort */
  }
}

export function appendAutoEvolveCenterDiagnostics(
  userDataDir: string,
  records: readonly Record<string, unknown>[]
): void {
  for (const record of records) {
    appendAutoEvolveCenterDiagnostic(userDataDir, record)
  }
}

function readTailSync(filePath: string, maxBytes: number): string {
  const handle = openSync(filePath, 'r')
  try {
    const size = statSync(filePath).size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const buffer = Buffer.alloc(length)
    readSync(handle, buffer, 0, length, start)
    return buffer.toString('utf8')
  } finally {
    closeSync(handle)
  }
}

/** Ingest a Python sidecar into the main-owned sink. Returns ingested line count;
 *  sidecar paths and raw payloads are never copied into records. */
export function ingestAutoEvolveCenterSidecar(userDataDir: string, sidecarPath: string): number {
  try {
    if (!existsSync(sidecarPath)) {
      return 0
    }
    const text = readTailSync(sidecarPath, MAX_SIDECAR_BYTES)
    const lines = text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .slice(-MAX_SIDECAR_LINES)
    const records: Record<string, unknown>[] = []
    for (const line of lines) {
      try {
        const raw: unknown = JSON.parse(line)
        const parsed = SidecarRecordSchema.safeParse(raw)
        if (parsed.success) {
          records.push({ ...parsed.data, source: 'python' })
        }
      } catch {
        /* skip malformed diagnostic lines */
      }
    }
    appendAutoEvolveCenterDiagnostics(userDataDir, records)
    return records.length
  } catch {
    return 0
  }
}

export function removeAutoEvolveCenterSidecar(sidecarPath: string): void {
  try {
    if (existsSync(sidecarPath)) {
      unlinkSync(sidecarPath)
    }
  } catch {
    /* best effort */
  }
}
