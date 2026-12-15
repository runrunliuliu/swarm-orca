import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentCandidateConfig,
  AgentQuotaRoutingConfig
} from '../../shared/agent-quota-routing-types'
import { validateAgentQuotaRoutingConfig } from './routing-config'
import type { DefaultLaunchIdentity } from './default-launch-path'
import { parseTomlTableHeaderPath } from '../codex/config-toml-key-path'
import { readCodexTopLevelModelProvider } from '../codex/codex-model-provider-config'
import {
  createTomlLineScanState,
  getTomlTableHeader,
  isTomlStructuralLine,
  parseTomlSingleLineStringValue,
  updateTomlLineScanState
} from '../codex/config-toml-line-scan'

type Settings = { model?: string; effort?: string; provider?: string }

function readSettings(file: string, legacy?: Map<string, Settings>): Settings {
  const contents = readFileSync(file, 'utf8')
  const root: Settings = { provider: readCodexTopLevelModelProvider(contents) ?? undefined }
  let target: Settings | undefined = root
  let state = createTomlLineScanState()
  for (const line of contents.split(/\r?\n/)) {
    const structural = isTomlStructuralLine(state)
    state = updateTomlLineScanState(state, line)
    if (!structural) {
      continue
    }
    const header = getTomlTableHeader(line)
    if (header) {
      target = undefined
      const table = parseTomlTableHeaderPath(header)
      if (legacy && table && !table.isArray && table.segments.length === 2) {
        const [section, name] = table.segments
        if (section === 'profiles' && name.trim()) {
          target = {}
          legacy.set(name, target)
        }
      }
      continue
    }
    const key = /^\s*(model|model_reasoning_effort)\s*=/.exec(line)
    if (target && key) {
      const value = parseTomlSingleLineStringValue(line, key[0].length)?.value.trim()
      if (value) {
        target[key[1] === 'model' ? 'model' : 'effort'] = value
      }
    }
  }
  return root
}

function readCodexRoutingProfiles(dir: string) {
  const entries = new Map<string, Settings>()
  const base = join(dir, 'config.toml')
  const defaults = existsSync(base) ? readSettings(base, entries) : {}
  const suffix = '.config.toml'
  const standalone = new Set<string>()
  const files = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []
  for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!file.isFile() || !file.name.endsWith(suffix)) {
      continue
    }
    const name = file.name.slice(0, -suffix.length).trim()
    if (name && file.name === `${name}${suffix}`) {
      standalone.add(name)
      entries.set(name, readSettings(join(dir, file.name)))
    }
  }

  const profiles = Array.from(entries)
    .filter(([, settings]) => settings.model || settings.effort)
    .map(([name, settings]) => ({ name, ...defaults, ...settings }))
  return { defaults, profiles, standalone }
}

export function codexRoutingCandidates(
  dir: string,
  slugify: (name: string) => string
): AgentCandidateConfig[] {
  const { defaults, profiles } = readCodexRoutingProfiles(dir)
  const candidates = profiles.map(({ name, model, effort }): AgentCandidateConfig => {
    const heavy = effort === 'high' || effort === 'xhigh'
    return {
      candidateId: `codex:${slugify(name)}`,
      agent: 'codex',
      profile: name,
      ...(model ? { modelId: model } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      poolId: 'codex_code_plan',
      enabled: true,
      allowedTaskTiers: heavy ? ['standard', 'heavy'] : ['light', 'standard', 'heavy'],
      taskAffinity: heavy ? { standard: 85, heavy: 98 } : { light: 75, standard: 88, heavy: 90 },
      capabilities: ['code', 'review']
    }
  })
  if (defaults.model && !profiles.some((profile) => profile.model === defaults.model)) {
    candidates.unshift({
      candidateId: `codex:${slugify(defaults.model)}`,
      agent: 'codex',
      profile: defaults.model,
      modelId: defaults.model,
      ...(defaults.effort ? { reasoningEffort: defaults.effort } : {}),
      poolId: 'codex_code_plan',
      enabled: true,
      allowedTaskTiers: ['light', 'standard', 'heavy'],
      taskAffinity: { light: 70, standard: 90, heavy: 95 },
      capabilities: ['code', 'review']
    })
  }
  return candidates
}

/** Refresh only Codex models. Keep policy on matching IDs and leave other agents untouched. */
export function mergeCodexRoutingConfig(
  existing: unknown,
  generated: AgentQuotaRoutingConfig
): AgentQuotaRoutingConfig {
  const parsed = validateAgentQuotaRoutingConfig(existing)
  if (!parsed.ok) {
    throw new Error(`Invalid existing routing config: ${parsed.errors.join('; ')}`)
  }
  const previous = parsed.config
  const codex = generated.candidates.filter((row) => row.agent === 'codex')
  if (!codex.length || codex.some((row) => !row.modelId)) {
    throw new Error('Cannot refresh Codex candidates without resolved models')
  }
  const oldById = new Map(
    previous.candidates.filter((row) => row.agent === 'codex').map((row) => [row.candidateId, row])
  )
  const refreshed = codex.map((row) => {
    const old = oldById.get(row.candidateId)
    if (!old) {
      return row
    }
    const updated = { ...old, profile: row.profile, modelId: row.modelId }
    if (row.reasoningEffort) {
      updated.reasoningEffort = row.reasoningEffort
    } else {
      delete updated.reasoningEffort
    }
    return updated
  })
  const pools = [...previous.pools]
  for (const pool of generated.pools) {
    if (
      refreshed.some((row) => row.poolId === pool.poolId) &&
      !pools.some((item) => item.poolId === pool.poolId)
    ) {
      pools.push(pool)
    }
  }
  const candidates = previous.candidates.filter((row) => row.agent !== 'codex')
  const first = previous.candidates.findIndex((row) => row.agent === 'codex')
  candidates.splice(first === -1 ? candidates.length : first, 0, ...refreshed)
  const result = validateAgentQuotaRoutingConfig({ ...previous, pools, candidates })
  if (!result.ok) {
    throw new Error(`Invalid merged routing config: ${result.errors.join('; ')}`)
  }
  return result.config
}

// The generator uses the model as the no-profile row's profile, not a named profile.
export function readCodexDefaultLaunchIdentity(
  dir: string,
  namedProfile?: string
): DefaultLaunchIdentity | null {
  try {
    if (process.env.CODEX_HOME && process.env.CODEX_HOME !== dir) {
      return null
    }
    const { defaults, profiles, standalone } = readCodexRoutingProfiles(dir)
    if (namedProfile !== undefined) {
      const selected = profiles.find((entry) => entry.name === namedProfile)
      const model = selected?.model
      // Hooks expose only the model. A shared model cannot prove which profile ran.
      if (
        !standalone.has(namedProfile) ||
        (defaults.provider ?? 'openai') !== 'openai' ||
        (selected?.provider ?? 'openai') !== 'openai' ||
        !model ||
        model === 'default' ||
        model === defaults.model ||
        profiles.filter((entry) => entry.model === model).length !== 1
      ) {
        return null
      }
      return { profile: namedProfile, modelId: model }
    }
    const model = defaults.model
    if (!model || profiles.some((profile) => profile.model === model || profile.name === model)) {
      return null
    }
    return { profile: model, modelId: model }
  } catch {
    return null
  }
}
