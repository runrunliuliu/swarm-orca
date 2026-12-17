import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { DefaultLaunchIdentity } from './default-launch-path'
import type { AntigravityModelCatalog } from './antigravity-model-catalog'
import { agentCustomModelLaunchId } from '../../shared/agent-custom-models-config'
import { readCodexDefaultLaunchIdentity } from './codex-routing-profiles'
import { resolveAntigravityDataRootDir } from '../antigravity-usage/antigravity-conversation-db'

// Auto-evolve AE-15 extended to non-Codex agents (issue #324). Each agent
// gets an explicit launch-arg builder and an independent pre-launch identity
// reader rooted at the agent's own config files. Anything without unique
// verifiable evidence returns null and stays `launch_path_unverified` —
// never a weaker pass.

export type AutoEvolveLaunchCandidate = {
  profile: string
  modelId: string
}

/** Explicit `--` args appended to the agent launch for an auto-evolve
 *  candidate, or null when the agent has no verifiable explicit launch. */
export function autoEvolveLaunchAgentArgs(
  agent: string,
  candidate: AutoEvolveLaunchCandidate
): string | null {
  switch (agent) {
    case 'codex':
      // Only the reserved 'default' marker means a bare launch. A named profile
      // keeps its --profile flag even when its name equals its model, because
      // the profile's own config can still differ from the bare default.
      return candidate.profile === 'default'
        ? `--model ${candidate.modelId}`
        : `--profile ${candidate.profile} --model ${candidate.modelId}`
    case 'devin':
      // modelId is the resolved variant UID; devin --model accepts it directly,
      // bypassing family→variant resolution so the launched model is pinned.
      return `--model ${candidate.modelId}`
    case 'pi':
      // profile is the `provider/model` selector pi --model expects; a
      // 'default' row carries the selector in modelId instead.
      return `--model ${candidate.profile === 'default' ? candidate.modelId : candidate.profile}`
    case 'codebuddy':
      // models.json entries launch as `custom-local:<id>` (see
      // agentCustomModelLaunchId); the observed hook/session model is the raw id.
      return `--model ${agentCustomModelLaunchId('codebuddy', candidate.modelId)}`
    case 'antigravity':
      // agy --model takes the catalog slug; the identity reader guarantees
      // modelId is one before this arg is ever built.
      return `--model ${candidate.modelId}`
    default:
      return null
  }
}

/** Agents with an explicit auto-evolve launch-arg spec. Unregistered agents
 *  return false — they can never produce verifiable launch args and stay
 *  fail-closed. */
export function hasAutoEvolveLaunchSpec(agent: string): boolean {
  return (
    agent === 'codex' ||
    agent === 'devin' ||
    agent === 'pi' ||
    agent === 'codebuddy' ||
    agent === 'antigravity'
  )
}

export type AutoEvolveIdentityRoots = {
  codexHome?: string
  devinConfigDir?: string
  piAgentDir?: string
  codebuddyDir?: string
  antigravityDir?: string
}

function resolveRoots(roots: AutoEvolveIdentityRoots): Required<AutoEvolveIdentityRoots> {
  const home = homedir()
  return {
    codexHome: roots.codexHome ?? join(home, '.codex'),
    devinConfigDir: roots.devinConfigDir ?? join(home, '.config', 'devin'),
    piAgentDir: roots.piAgentDir ?? join(home, '.pi', 'agent'),
    codebuddyDir: roots.codebuddyDir ?? join(home, '.codebuddy'),
    antigravityDir: roots.antigravityDir ?? resolveAntigravityDataRootDir()
  }
}

function readJsonFile(path: string): unknown {
  try {
    if (!existsSync(path)) {
      return undefined
    }
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

// --- Devin ---------------------------------------------------------------
// ~/.config/devin/config.json carries agent.model (a variant UID) and
// agent.preferred_family_models (family → variant). ~/.config/devin/models.json
// is Orca's pin file listing family ids that `devin --model` resolves.
// sessions.db reports the variant UID, so modelId is always the variant.

function readDevinModelMaps(devinConfigDir: string): {
  defaultModel: string | null
  preferred: Map<string, string>
  families: Set<string>
} | null {
  const config = readJsonFile(join(devinConfigDir, 'config.json'))
  const models = readJsonFile(join(devinConfigDir, 'models.json'))
  if (!isRecord(config) || !isRecord(config.agent) || !isRecord(models)) {
    return null
  }
  const preferred = new Map<string, string>()
  const rawPref = config.agent.preferred_family_models
  if (isRecord(rawPref)) {
    for (const [family, variant] of Object.entries(rawPref)) {
      if (nonEmptyString(family) && nonEmptyString(variant)) {
        preferred.set(family, variant)
      }
    }
  }
  const families = new Set<string>()
  if (Array.isArray(models.models)) {
    for (const entry of models.models) {
      if (isRecord(entry) && nonEmptyString(entry.id)) {
        families.add(entry.id)
      }
    }
  }
  return {
    defaultModel: nonEmptyString(config.agent.model) ? config.agent.model : null,
    preferred,
    families
  }
}

function devinIdentityForProfile(
  profile: string,
  maps: NonNullable<ReturnType<typeof readDevinModelMaps>>
): DefaultLaunchIdentity | null {
  // Family profile: `--model <family>` resolves through preferred_family_models.
  if (maps.families.has(profile)) {
    const variant = maps.preferred.get(profile)
    return variant ? { profile, modelId: variant } : null
  }
  // Variant profile: `--model <variant>` pins the UID directly; it must be a
  // configured preferred variant so the choice is locally grounded.
  if ([...maps.preferred.values()].includes(profile)) {
    return { profile, modelId: profile }
  }
  return null
}

function readDevinLaunchIdentity(
  devinConfigDir: string,
  namedProfile?: string
): DefaultLaunchIdentity | null {
  const maps = readDevinModelMaps(devinConfigDir)
  if (!maps) {
    return null
  }
  if (namedProfile !== undefined) {
    return devinIdentityForProfile(namedProfile, maps)
  }
  const model = maps.defaultModel
  if (!model) {
    return null
  }
  // agent.model may be a family id or a variant UID.
  if (maps.families.has(model)) {
    const variant = maps.preferred.get(model)
    return variant ? { profile: model, modelId: variant } : null
  }
  const owners = [...maps.preferred.entries()].filter(([, variant]) => variant === model)
  if (owners.length !== 1) {
    return null
  }
  return { profile: owners[0][0], modelId: model }
}

// --- Pi ------------------------------------------------------------------
// ~/.pi/agent/models.json declares custom providers; models-store.json is the
// CLI's own builtin catalog (top-level provider keys); auth.json marks
// credentialed providers. settings.json defaultProvider/defaultModel form the
// default `provider/model` selector. Hook status rows report the same
// `provider/model` selector as `model`.

function readPiProviderModels(piAgentDir: string): { providers: Map<string, Set<string>> } | null {
  const providers = new Map<string, Set<string>>()
  const addProvider = (key: string, models: unknown) => {
    if (!nonEmptyString(key) || !Array.isArray(models)) {
      return
    }
    const set = providers.get(key) ?? new Set<string>()
    for (const entry of models) {
      if (isRecord(entry) && nonEmptyString(entry.id)) {
        set.add(entry.id)
      }
    }
    providers.set(key, set)
  }
  const custom = readJsonFile(join(piAgentDir, 'models.json'))
  if (isRecord(custom) && isRecord(custom.providers)) {
    for (const [key, provider] of Object.entries(custom.providers)) {
      if (isRecord(provider)) {
        addProvider(key, provider.models)
      }
    }
  }
  const store = readJsonFile(join(piAgentDir, 'models-store.json'))
  if (isRecord(store)) {
    for (const [key, provider] of Object.entries(store)) {
      if (isRecord(provider)) {
        addProvider(key, provider.models)
      }
    }
  }
  if (providers.size === 0) {
    return null
  }
  return { providers }
}

function piSelectorValid(selector: string, providers: Map<string, Set<string>>): boolean {
  const slash = selector.indexOf('/')
  if (slash <= 0 || slash === selector.length - 1) {
    return false
  }
  const provider = selector.slice(0, slash)
  const model = selector.slice(slash + 1)
  return providers.get(provider)?.has(model) ?? false
}

function readPiLaunchIdentity(
  piAgentDir: string,
  namedProfile?: string
): DefaultLaunchIdentity | null {
  const catalogs = readPiProviderModels(piAgentDir)
  if (!catalogs) {
    return null
  }
  const selector =
    namedProfile ??
    (() => {
      const settings = readJsonFile(join(piAgentDir, 'settings.json'))
      if (!isRecord(settings)) {
        return null
      }
      const provider = settings.defaultProvider
      const model = settings.defaultModel
      return nonEmptyString(provider) && nonEmptyString(model) ? `${provider}/${model}` : null
    })()
  if (!selector || !piSelectorValid(selector, catalogs.providers)) {
    return null
  }
  return { profile: selector, modelId: selector }
}

// --- CodeBuddy -----------------------------------------------------------
// ~/.codebuddy/models.json lists custom models by raw id; settings.json
// `model` is the configured default. Launch needs the `custom-local:` prefix
// (agentCustomModelLaunchId) but the identity — and what session evidence
// reports — is the raw id.

function readCodebuddyLaunchIdentity(
  codebuddyDir: string,
  namedProfile?: string
): DefaultLaunchIdentity | null {
  const models = readJsonFile(join(codebuddyDir, 'models.json'))
  if (!isRecord(models) || !Array.isArray(models.models)) {
    return null
  }
  const ids = new Set<string>()
  for (const entry of models.models) {
    if (isRecord(entry) && nonEmptyString(entry.id)) {
      ids.add(entry.id)
    }
  }
  const profile =
    namedProfile ??
    (() => {
      const settings = readJsonFile(join(codebuddyDir, 'settings.json'))
      return isRecord(settings) && nonEmptyString(settings.model) ? settings.model : null
    })()
  if (!profile || !ids.has(profile)) {
    return null
  }
  return { profile, modelId: profile }
}

// --- Antigravity ---------------------------------------------------------
// `agy models` is the only authority on launch slugs; settings.json `model`
// stores a display LABEL (e.g. "Gemini 4 Neon (Medium)"), so the default
// path resolves label → slug through the catalog's unique labelToSlug map.
// Without a ready catalog there is no independent evidence: null.

function readAntigravityLaunchIdentity(
  antigravityDir: string,
  namedProfile: string | undefined,
  catalog: AntigravityModelCatalog | null
): DefaultLaunchIdentity | null {
  if (catalog === null) {
    return null
  }
  if (namedProfile !== undefined) {
    // A named profile IS the launch slug (`agy --model <slug>`).
    return catalog.slugs.has(namedProfile) ? { profile: namedProfile, modelId: namedProfile } : null
  }
  const settings = readJsonFile(join(antigravityDir, 'settings.json'))
  const model = isRecord(settings) && nonEmptyString(settings.model) ? settings.model.trim() : null
  if (!model) {
    return null
  }
  const slug = catalog.slugs.has(model) ? model : catalog.labelToSlug.get(model)
  return slug ? { profile: 'default', modelId: slug } : null
}

/** Independent pre-launch identity for an auto-evolve candidate's agent.
 *  `profile` undefined asks what a no-override launch runs; a named profile
 *  asks what `--profile/--model <profile>` resolves to. Codex delegates to
 *  its TOML profile reader; agents without unique verifiable evidence
 *  (antigravity without a ready model catalog, and anything unregistered)
 *  return null. */
export function readAutoEvolveLaunchIdentity(
  agent: string,
  profile: string | undefined,
  roots: AutoEvolveIdentityRoots = {},
  antigravityCatalog: AntigravityModelCatalog | null = null
): DefaultLaunchIdentity | null {
  try {
    const resolved = resolveRoots(roots)
    // 'default' is the reserved no-override marker: it asks the same question
    // as undefined, never a profile literally named "default".
    const named = profile === 'default' ? undefined : profile
    switch (agent) {
      case 'codex': {
        const identity = readCodexDefaultLaunchIdentity(resolved.codexHome, named)
        if (identity || named === undefined) {
          return identity
        }
        // Generated no-override row: its profile IS the default model and the
        // bare launch realizes it (the generator emits it only when no named
        // profile claims that model), so the bare identity verifies that row.
        const bare = readCodexDefaultLaunchIdentity(resolved.codexHome, undefined)
        if (bare !== null && bare.profile === named && bare.modelId === named) {
          return { profile: named, modelId: bare.modelId }
        }
        return null
      }
      case 'devin':
        return readDevinLaunchIdentity(resolved.devinConfigDir, named)
      case 'pi':
        return readPiLaunchIdentity(resolved.piAgentDir, named)
      case 'codebuddy':
        return readCodebuddyLaunchIdentity(resolved.codebuddyDir, named)
      case 'antigravity':
        return readAntigravityLaunchIdentity(resolved.antigravityDir, named, antigravityCatalog)
      default:
        return null
    }
  } catch {
    return null
  }
}
