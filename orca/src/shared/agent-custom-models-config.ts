/**
 * Per-agent `models.json` custom-model entries on the executing host, reduced
 * to the two fields the delivery dialog may show (issue #250).
 *
 * Why a parser and not the raw file: these files also carry `apiKey`, `url`
 * and compat knobs. Nothing here may forward those into the UI, an RPC result
 * or a log, so each parse extracts `id` + `name` and drops everything else.
 */

export type AgentCustomModel = {
  /** The config-scoped identifier. For CodeBuddy this is the raw models.json
   *  id (`deepseek-v4.1-flash`); for Pi it is the `provider/model` selector
   *  the CLI's `--model` flag expects. */
  id: string
  /** The configured display name; falls back to the id when unnamed. */
  name: string
}

/** One agent's host config file: where it lives under the executing host's
 *  home (`configPath`, posix-separated) and how to reduce its text to
 *  display-safe entries. `exclusive` marks an Orca-managed file whose entries
 *  ARE the candidate list — the catalog seed and the live `listModels` probe
 *  are skipped while it yields rows (Devin's pinned model list). */
export type AgentCustomModelConfigSource = {
  configPath: string
  parse: (text: string) => AgentCustomModel[]
  exclusive?: boolean
}

/** The CLI-side spelling of a CodeBuddy models.json entry: `codebuddy --model`
 *  accepts `custom-local:<id>` for locally configured models, which keeps them
 *  distinct from a built-in model that happens to share the id. Pi needs no
 *  prefix — its `provider/model` selector is already namespaced. */
export const CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX = 'custom-local:'

export function agentCustomModelLaunchId(agent: string, id: string): string {
  // Idempotent: an id that already carries the prefix is a launch value, not a
  // config id, and must not be prefixed twice.
  return agent === 'codebuddy' && !id.startsWith(CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX)
    ? `${CODEBUDDY_CUSTOM_MODEL_LAUNCH_PREFIX}${id}`
    : id
}

/** Wire shape shared by the IPC handler, the runtime RPC method and the
 *  renderer: `ok:false` means the host could not be read (unreachable relay,
 *  unreadable home); `ok:true` with an empty list is the ordinary "no custom
 *  models configured" answer. */
export type AgentCustomModelsRead =
  | { ok: true; models: AgentCustomModel[] }
  | { ok: false }

const MAX_CUSTOM_MODELS = 500

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse a `{models:[{id,name,...}]}` config document into display-safe
 *  entries — the shape CodeBuddy's `~/.codebuddy/models.json` and Orca's
 *  Devin model pin file share. Any malformed input — bad JSON, a non-array
 *  `models`, non-object rows — yields the entries that are still well-formed,
 *  never a throw and never a partial secret. */
export function parseModelListConfig(text: string): AgentCustomModel[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.models)) {
    return []
  }
  const seen = new Set<string>()
  const result: AgentCustomModel[] = []
  for (const entry of parsed.models) {
    if (result.length >= MAX_CUSTOM_MODELS) {
      break
    }
    if (!isRecord(entry) || typeof entry.id !== 'string') {
      continue
    }
    const id = entry.id.trim()
    if (id === '' || seen.has(id)) {
      continue
    }
    seen.add(id)
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    result.push({ id, name: name === '' ? id : name })
  }
  return result
}

/** Parse Pi's `~/.pi/agent/models.json` text. Custom models live under
 *  `providers.<key>.models[]`; `apiKey`/`baseUrl`/`api` sit on the provider
 *  and never cross the wire. The emitted id is the `<provider>/<model>`
 *  selector `pi --model` accepts — the provider key is the namespace that
 *  keeps a custom entry distinct from a built-in model sharing the id. */
export function parsePiModelsConfig(text: string): AgentCustomModel[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!isRecord(parsed) || !isRecord(parsed.providers)) {
    return []
  }
  const seen = new Set<string>()
  const result: AgentCustomModel[] = []
  for (const [provider, providerConfig] of Object.entries(parsed.providers)) {
    if (result.length >= MAX_CUSTOM_MODELS) {
      break
    }
    if (!isRecord(providerConfig) || !Array.isArray(providerConfig.models)) {
      continue
    }
    for (const entry of providerConfig.models) {
      if (result.length >= MAX_CUSTOM_MODELS) {
        break
      }
      if (!isRecord(entry) || typeof entry.id !== 'string') {
        continue
      }
      const modelId = entry.id.trim()
      if (modelId === '') {
        continue
      }
      const id = `${provider}/${modelId}`
      if (seen.has(id)) {
        continue
      }
      seen.add(id)
      const name = typeof entry.name === 'string' ? entry.name.trim() : ''
      result.push({ id, name: name === '' ? id : name })
    }
  }
  return result
}

/** Agents whose executing-host config file can declare extra `--model` values
 *  (issue #250). CodeBuddy reads `~/.codebuddy/models.json`, Pi reads
 *  `~/.pi/agent/models.json`; Devin has no models.json of its own, so Orca
 *  reads its own pin file at `~/.config/devin/models.json` — an Orca-defined
 *  document whose `id` is a catalog slug/UID `devin --model` resolves, and
 *  whose non-empty result replaces the seed+probe candidates outright. The
 *  wire is agent-keyed so a further source lands without a new channel. */
export const AGENT_CUSTOM_MODEL_CONFIGS: Readonly<
  Record<string, AgentCustomModelConfigSource>
> = {
  codebuddy: { configPath: '.codebuddy/models.json', parse: parseModelListConfig },
  pi: { configPath: '.pi/agent/models.json', parse: parsePiModelsConfig },
  devin: {
    configPath: '.config/devin/models.json',
    parse: parseModelListConfig,
    exclusive: true
  }
}

export function getAgentCustomModelConfigSource(
  agent: string
): AgentCustomModelConfigSource | undefined {
  return AGENT_CUSTOM_MODEL_CONFIGS[agent]
}
