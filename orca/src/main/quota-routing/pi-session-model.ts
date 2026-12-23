import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import type { ActiveAgentTerminal } from './pool-terminal-attribution'

// Legacy Pi hooks only reported the session. Only a single, observed
// provider/model in that exact local session can stand in for the missing stamp.
const MAX_BYTES = 4 * 1024 * 1024

export type PiSession = { id: string; path: string; cwd: string; receivedAt: number }

export type QuotaStatusRow = {
  providerSessionOnly?: boolean
  agentType?: string | null
  model?: string | null
  providerSession?: { id?: string | null; transcriptPath?: string } | null
  connectionId?: string | null
  restoredUnconfirmed?: boolean
  worktreeId?: string
  receivedAt?: number
}

export function piSessionForRow(row: QuotaStatusRow): { piSession?: PiSession } {
  const session = row.providerSession
  if (
    row.agentType !== 'pi' ||
    row.model ||
    row.connectionId !== null ||
    row.restoredUnconfirmed ||
    row.providerSessionOnly ||
    !session?.id ||
    !session.transcriptPath ||
    !row.receivedAt ||
    !row.worktreeId?.includes('::')
  ) {
    return {}
  }
  const cwd = row.worktreeId.slice(row.worktreeId.indexOf('::') + 2)
  return {
    piSession: { id: session.id, path: session.transcriptPath, cwd, receivedAt: row.receivedAt }
  }
}

async function readModel(session: PiSession): Promise<string | null> {
  const root = join(
    process.env.ORCA_PI_SOURCE_AGENT_DIR ||
      process.env.PI_CODING_AGENT_DIR ||
      join(homedir(), '.pi', 'agent'),
    'sessions'
  )
  if (!isAbsolute(session.path) || !session.path.endsWith('.jsonl') || !isAbsolute(session.cwd)) {
    return null
  }
  const base = await realpath(root)
  const path = await realpath(session.path)
  if (!path.startsWith(base + sep) || !path.endsWith('.jsonl')) {
    return null
  }
  const info = await stat(path)
  if (!info.isFile() || info.size > MAX_BYTES) {
    return null
  }
  const file = await open(path, 'r')
  try {
    const opened = await file.stat()
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      return null
    }
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size || bytes[bytesRead - 1] !== 10) {
      return null
    }
    const lines = bytes.toString('utf8', 0, bytesRead).trimEnd().split('\n')
    const header = JSON.parse(lines[0])
    if (header.type !== 'session' || header.id !== session.id || header.cwd !== session.cwd) {
      return null
    }
    let observed: string | null = null
    let assistant = false
    for (const line of lines.slice(1)) {
      const entry = JSON.parse(line)
      if (entry.type === 'session') {
        return null
      }
      const change = entry.type === 'model_change'
      if (!change && !(entry.type === 'message' && entry.message?.role === 'assistant')) {
        continue
      }
      const provider = change ? entry.provider : entry.message.provider
      const model = change ? entry.modelId : entry.message.model
      if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) {
        return null
      }
      const selector = `${provider}/${model}`
      if (observed && observed !== selector) {
        return null
      }
      observed = selector
      if (!change) {
        assistant = true
      }
    }
    return assistant ? observed : null
  } finally {
    await file.close()
  }
}

export class PiSessionModels {
  private readonly models = new Map<string, string>()
  private readonly pending = new Map<string, Promise<string | null>>()

  async prepare(terminals: readonly ActiveAgentTerminal[]): Promise<void> {
    for (const { piSession } of terminals) {
      if (!piSession) {
        continue
      }
      const key = JSON.stringify(piSession)
      this.models.delete(key)
      let lookup = this.pending.get(key)
      if (!lookup) {
        lookup = readModel(piSession)
          .catch(() => null)
          .finally(() => this.pending.delete(key))
        this.pending.set(key, lookup)
      }
      const model = await lookup
      if (model) {
        if (this.models.size >= 128) {
          this.models.clear()
        }
        this.models.set(key, model)
      }
    }
  }

  resolve(session: PiSession): string | null {
    return this.models.get(JSON.stringify(session)) ?? null
  }
}
