import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  getAgentCustomModelConfigSource,
  type AgentCustomModel,
  type AgentCustomModelsRead
} from '../shared/agent-custom-models-config'
import { getActiveMultiplexer } from './ssh/ssh-target-registry'
import { getWslHomeAsync } from './wsl'

/**
 * The custom models an agent's own config file declares on the host that will
 * run it (issue #250). Only `id` + `name` ever leave this module — the file
 * also carries api keys and endpoints, which must not reach the UI, an RPC
 * result or a log.
 *
 * Routing mirrors model discovery: `connectionId` reads through the SSH
 * relay's `fs.readFile` (its `expandTilde` resolves `~` to the remote user's
 * home), `wslDistro` reads the WSL home through its `\\wsl$` UNC path, and
 * neither means this machine's home directory.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

async function readLocalConfigFile(
  filePath: string,
  parse: (text: string) => AgentCustomModel[]
): Promise<AgentCustomModelsRead> {
  try {
    return { ok: true, models: parse(await readFile(filePath, 'utf8')) }
  } catch (error) {
    // ENOENT is the ordinary "no custom models configured" answer, not a
    // failure; anything else (permissions, a directory) degrades the same
    // way — the dialog falls back to catalog ids and manual input.
    if (isEnoent(error)) {
      return { ok: true, models: [] }
    }
    return { ok: false }
  }
}

async function readSshConfigFile(
  connectionId: string,
  configPath: string,
  parse: (text: string) => AgentCustomModel[]
): Promise<AgentCustomModelsRead> {
  try {
    // Why inside the try: a process without the SSH resolver installed throws
    // rather than returning undefined, and the contract here is a plain
    // "host unreadable" answer, never a rejected IPC/RPC.
    const mux = getActiveMultiplexer(connectionId)
    if (!mux) {
      return { ok: false }
    }
    const result: unknown = await mux.request('fs.readFile', {
      filePath: `~/${configPath}`
    })
    if (!isRecord(result) || result.isBinary === true || typeof result.content !== 'string') {
      return { ok: false }
    }
    return { ok: true, models: parse(result.content) }
  } catch {
    // Older relays and unreachable hosts both land here; either way there are
    // no host-configured candidates to offer.
    return { ok: false }
  }
}

/** Read one agent's host-configured custom models. `agent` is a TuiAgent;
 *  only agents with a known config file produce entries — everything else
 *  answers an empty list rather than an error. */
export async function readAgentCustomModels(args: {
  agent: string
  connectionId?: string | null
  wslDistro?: string | null
}): Promise<AgentCustomModelsRead> {
  const source = getAgentCustomModelConfigSource(args.agent)
  if (!source) {
    return { ok: true, models: [] }
  }
  const segments = source.configPath.split('/')
  if (args.connectionId) {
    return readSshConfigFile(args.connectionId, source.configPath, source.parse)
  }
  if (args.wslDistro) {
    const home = await getWslHomeAsync(args.wslDistro)
    if (!home) {
      return { ok: false }
    }
    return readLocalConfigFile(join(home, ...segments), source.parse)
  }
  return readLocalConfigFile(join(homedir(), ...segments), source.parse)
}
