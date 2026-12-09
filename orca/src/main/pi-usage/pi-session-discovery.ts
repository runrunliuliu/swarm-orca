/**
 * Discovery for pi session logs: which files exist, which session each one holds, and
 * which cwd the session ran in.
 *
 * Layout (verified on this host against `~/.pi/agent/sessions`):
 *
 *   <agent-dir>/sessions/<encoded-cwd>/<ISO-timestamp>_<sessionId>.jsonl
 *
 * `PI_CODING_AGENT_DIR` names pi's agent directory, not the session root: the docs
 * (`pi-coding-agent/docs/environment-variables.md`) call it the config directory whose
 * default is `~/.pi/agent`, and `sessions/` is a sibling of `settings.json` there.
 *
 * The `<encoded-cwd>` directory name is an **opaque** encoding of the cwd (`/` replaced by
 * `-`, wrapped in `-`/`--`, verified against the seven directories on this host). This
 * module never decodes it: on any platform where the encoding differs the header record
 * still states the real cwd, and copying or symlinking a session tree under a different
 * agent dir would make a decoded name silently wrong. Only the header's `cwd` is used.
 */
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { readJsonlLinesFromOffset } from '../usage/jsonl-line-offsets'
import { extractString } from '../usage/usage-record-coercion'

export type PiSessionFileRef = {
  path: string
  /** Session id from the header record, or from the filename when the header is missing. */
  sessionId: string
  /** cwd recorded in the header. `null` when the header is absent or has no cwd. */
  cwd: string | null
  /** Opaque directory name the file was found under; diagnostics only, never parsed. */
  groupDirName: string
}

export type PiSessionHeader = {
  sessionId: string | null
  cwd: string | null
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function resolvePiSessionsRootDir(agentDir?: string): string {
  const configured = agentDir?.trim() || process.env.PI_CODING_AGENT_DIR?.trim()
  return join(configured && configured.length > 0 ? configured : join(homedir(), '.pi', 'agent'), 'sessions')
}

/**
 * Roots to scan. A duplicate root (or a symlinked twin) makes the same file reachable
 * twice, so callers get a de-duplicated list here and file aliases are de-duplicated
 * again in `listPiSessionFiles`.
 */
export function resolvePiSessionsRootDirs(agentDirs?: readonly string[]): string[] {
  if (!agentDirs || agentDirs.length === 0) {
    return [resolvePiSessionsRootDir()]
  }
  const roots = agentDirs.map((agentDir) => resolvePiSessionsRootDir(agentDir))
  return roots.filter((root, index) => roots.indexOf(root) === index)
}

/** `<timestamp>_<sessionId>.jsonl`; the timestamp itself contains no underscore. */
export function parsePiSessionFileName(fileName: string): { sessionId: string; timestamp: string | null } {
  const base = fileName.endsWith('.jsonl') ? fileName.slice(0, -'.jsonl'.length) : fileName
  const separator = base.indexOf('_')
  if (separator <= 0) {
    return { sessionId: base, timestamp: null }
  }
  return { sessionId: base.slice(separator + 1), timestamp: base.slice(0, separator) }
}

async function readFirstJsonlLine(filePath: string): Promise<string | null> {
  for await (const { line } of readJsonlLinesFromOffset(filePath, 0)) {
    return line
  }
  return null
}

/** Reads only the header line; a truncated or foreign first line yields `null` fields. */
export async function readPiSessionHeader(filePath: string): Promise<PiSessionHeader> {
  let line: string | null
  try {
    line = await readFirstJsonlLine(filePath)
  } catch {
    return { sessionId: null, cwd: null }
  }
  if (line === null) {
    return { sessionId: null, cwd: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { sessionId: null, cwd: null }
  }
  if (!isJsonRecord(parsed)) {
    return { sessionId: null, cwd: null }
  }
  const header = parsed
  if (header.type !== 'session') {
    return { sessionId: null, cwd: null }
  }
  return { sessionId: extractString(header.id), cwd: extractString(header.cwd) }
}

async function getPhysicalFileId(filePath: string): Promise<string> {
  try {
    const fileStat = await stat(filePath, { bigint: true })
    if (fileStat.ino !== 0n) {
      return `${fileStat.dev}:${fileStat.ino}`
    }
  } catch {}
  try {
    return `path:${await realpath(filePath)}`
  } catch {
    return `unreadable:${filePath}`
  }
}

async function listSessionFilesIn(rootDir: string): Promise<string[]> {
  const files: string[] = []
  for (const group of await readdir(rootDir, { withFileTypes: true })) {
    if (!group.isDirectory()) {
      continue
    }
    const groupDir = join(rootDir, group.name)
    for (const entry of await readdir(groupDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(join(groupDir, entry.name))
      }
    }
  }
  return files
}

/**
 * Enumerates every session file under `agentDirs` (default: the host's pi agent dir).
 *
 * - A missing root is not an error: pi was never run there, so the list is empty.
 * - Any other root failure (permissions, I/O) is rethrown so the scan can report it in
 *   `lastScanError` instead of pretending the source has no history.
 * - Files reachable through two roots are returned once, keyed by physical file id.
 * - Several files may share one session id (a resumed or copied session); they are all
 *   returned and the caller merges by session id, so the same turn is deduped by record
 *   id rather than by filename.
 */
export async function listPiSessionFiles(agentDirs?: readonly string[]): Promise<PiSessionFileRef[]> {
  const seenFileIds = new Set<string>()
  const refs: PiSessionFileRef[] = []
  for (const rootDir of resolvePiSessionsRootDirs(agentDirs)) {
    let filePaths: string[]
    try {
      filePaths = await listSessionFilesIn(rootDir)
    } catch (error) {
      if (isMissingPathError(error)) {
        continue
      }
      throw error
    }
    for (const filePath of filePaths.sort()) {
      const fileId = await getPhysicalFileId(filePath)
      if (seenFileIds.has(fileId)) {
        continue
      }
      seenFileIds.add(fileId)
      const header = await readPiSessionHeader(filePath)
      refs.push({
        path: filePath,
        sessionId: header.sessionId ?? parsePiSessionFileName(basename(filePath)).sessionId,
        cwd: header.cwd,
        groupDirName: basename(dirname(filePath))
      })
    }
  }
  return refs
}

/** Session id → every file that carries it, in stable path order. */
export function groupPiSessionFilesBySession(
  refs: readonly PiSessionFileRef[]
): Map<string, PiSessionFileRef[]> {
  const bySession = new Map<string, PiSessionFileRef[]>()
  for (const ref of refs) {
    const existing = bySession.get(ref.sessionId)
    if (existing) {
      existing.push(ref)
    } else {
      bySession.set(ref.sessionId, [ref])
    }
  }
  return bySession
}
