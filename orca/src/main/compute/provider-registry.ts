import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import {
  computeProviderManifestSchema,
  type ComputeProviderManifest
} from '../../shared/compute-types'

export type ComputeProviderEntry = {
  id: string
  /** Absolute provider directory containing `provider.json`. */
  dir: string
  manifest: ComputeProviderManifest
  manifestPath: string
}

export type ComputeProviderProblem = {
  dir: string
  code: 'PROVIDER_INVALID' | 'UNREADABLE'
  message: string
}

export type ComputeProviderDiscovery = {
  providers: ComputeProviderEntry[]
  problems: ComputeProviderProblem[]
}

export type ProviderDiscoveryOptions = {
  /** Defaults to `os.homedir()`; providers live under `<home>/.orca/compute/providers`. */
  homeDir?: string
  /** Extra provider roots, each scanned for `<root>/<id>/provider.json`. */
  extraDirs?: readonly string[]
  /** Env source for `ORCA_COMPUTE_PROVIDER_DIRS`; injectable for tests. */
  env?: NodeJS.ProcessEnv
}

export function computeProvidersRoot(homeDir: string = homedir()): string {
  return join(homeDir, '.orca', 'compute', 'providers')
}

function envExtraDirs(env: NodeJS.ProcessEnv): string[] {
  const raw = env.ORCA_COMPUTE_PROVIDER_DIRS
  if (!raw) {
    return []
  }
  return raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) {
      return false
    }
    if (process.platform === 'win32') {
      return /\.(exe|cmd|bat|com)$/i.test(path) || path.toLowerCase().endsWith('.ps1')
    }
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Bare command names resolve through PATH; path-like argv[0] resolves against the provider dir. */
function commandEntryExists(manifest: ComputeProviderManifest, dir: string): boolean {
  const program = manifest.command[0]
  if (program.includes('/') || program.includes('\\') || program.startsWith('.')) {
    return isExecutableFile(isAbsolute(program) ? program : resolve(dir, program))
  }
  const pathEnv = process.env.PATH ?? ''
  const extensions =
    process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  for (const entry of pathEnv.split(delimiter)) {
    if (!entry) {
      continue
    }
    for (const ext of extensions) {
      if (isExecutableFile(join(entry, program + ext.toLowerCase()))) {
        return true
      }
    }
  }
  return false
}

/**
 * `command` is an argv prefix like `["node", "./adapter.mjs"]`: argv[0] is
 * executable-checked above, but a path-like argument (the script an
 * interpreter runs) must at least exist inside the provider dir, otherwise
 * the provider only fails at call time.
 */
function commandScriptArgsExist(argv: readonly string[], dir: string): boolean {
  return argv.slice(1).every((arg) => {
    const pathLike = arg.startsWith('.') || arg.includes('/') || arg.includes('\\')
    if (!pathLike) {
      return true
    }
    try {
      return statSync(isAbsolute(arg) ? arg : resolve(dir, arg)).isFile()
    } catch {
      return false
    }
  })
}

function loadProvider(dir: string, problems: ComputeProviderProblem[]): ComputeProviderEntry | null {
  const manifestPath = join(dir, 'provider.json')
  let raw: string
  try {
    raw = readFileSync(manifestPath, 'utf-8')
  } catch (error) {
    problems.push({
      dir,
      code: 'UNREADABLE',
      message: `cannot read provider.json: ${error instanceof Error ? error.message : String(error)}`
    })
    return null
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    problems.push({
      dir,
      code: 'PROVIDER_INVALID',
      message: `provider.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    })
    return null
  }
  const parsed = computeProviderManifestSchema.safeParse(parsedJson)
  if (!parsed.success) {
    problems.push({
      dir,
      code: 'PROVIDER_INVALID',
      message: `provider.json failed schema validation: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')}`
    })
    return null
  }
  const manifest = parsed.data
  if (!commandEntryExists(manifest, dir) || !commandScriptArgsExist(manifest.command, dir)) {
    problems.push({
      dir,
      code: 'PROVIDER_INVALID',
      message: `command entry not found, not executable, or script argument missing: ${manifest.command.join(' ')}`
    })
    return null
  }
  if (
    manifest.serveCommand &&
    (!commandEntryExists({ ...manifest, command: manifest.serveCommand }, dir) ||
      !commandScriptArgsExist(manifest.serveCommand, dir))
  ) {
    problems.push({
      dir,
      code: 'PROVIDER_INVALID',
      message: `serveCommand entry not found or not executable: ${manifest.serveCommand.join(' ')}`
    })
    return null
  }
  return { id: manifest.id, dir, manifest, manifestPath }
}

function scanRoot(root: string, problems: ComputeProviderProblem[]): ComputeProviderEntry[] {
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return []
  }
  const found: ComputeProviderEntry[] = []
  for (const name of entries.sort()) {
    const dir = join(root, name)
    try {
      if (!statSync(dir).isDirectory()) {
        continue
      }
    } catch {
      continue
    }
    if (!existsSync(join(dir, 'provider.json'))) {
      continue
    }
    const provider = loadProvider(dir, problems)
    if (provider) {
      found.push(provider)
    }
  }
  return found
}

/**
 * Discover installed compute providers. Scan order is the builtin root first,
 * then each `ORCA_COMPUTE_PROVIDER_DIRS` entry; on an id collision the later
 * (extra-dir) entry wins so private/team providers can shadow the builtin set.
 */
export function discoverComputeProviders(
  options: ProviderDiscoveryOptions = {}
): ComputeProviderDiscovery {
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const roots = [computeProvidersRoot(homeDir), ...(options.extraDirs ?? envExtraDirs(env))]
  const providers = new Map<string, ComputeProviderEntry>()
  const problems: ComputeProviderProblem[] = []
  for (const root of roots) {
    for (const entry of scanRoot(root, problems)) {
      providers.set(entry.id, entry)
    }
  }
  return { providers: [...providers.values()].sort((a, b) => a.id.localeCompare(b.id)), problems }
}
