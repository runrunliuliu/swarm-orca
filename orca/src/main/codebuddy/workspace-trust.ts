import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser'
import { isPlainObject, readHooksJsonWithRaw, writeHooksJson } from '../agent-hooks/installer-utils'

export function resolveCodeBuddyTrustConfigFile(
  workspacePath: string,
  home: string,
  env: Record<string, string | undefined> | undefined
): string {
  const configDir = env?.CODEBUDDY_CONFIG_DIR?.trim()
  return configDir
    ? resolve(workspacePath, configDir, 'settings.json')
    : join(home, '.codebuddy', 'settings.json')
}

// Why: CodeBuddy only grants session trust for these system directories.
const SESSION_ONLY_DIRECTORIES =
  process.platform === 'win32'
    ? ['c:/windows', 'c:/program files', 'c:/program files (x86)', 'c:/system32']
    : ['/System', '/usr', '/bin', '/sbin', '/etc', '/var', '/tmp']

function isSessionOnlyDirectory(path: string): boolean {
  const key = process.platform === 'win32' ? path.toLowerCase() : path
  return SESSION_ONLY_DIRECTORIES.some((dir) => key === dir || key.startsWith(`${dir}/`))
}

export function markCodeBuddyWorkspaceTrusted(workspacePath: string, configFile: string): void {
  const canonicalPath = realpathSync.native(workspacePath)
  // Why: CodeBuddy interprets an entry containing "*" as a glob and normalizes backslashes.
  if (
    canonicalPath.includes('*') ||
    (process.platform !== 'win32' && canonicalPath.includes('\\'))
  ) {
    return
  }
  const trustedPath = canonicalPath
    .replaceAll('\\', '/')
    .replace(/^[a-z]:/, (drive) => drive.toUpperCase())
  if (
    isSessionOnlyDirectory(resolve(workspacePath).replaceAll('\\', '/')) ||
    isSessionOnlyDirectory(trustedPath)
  ) {
    return
  }
  const { raw, config: readable } = readHooksJsonWithRaw(configFile)
  if (raw === null && readable === null) {
    return
  }
  const hasBom = raw?.charCodeAt(0) === 0xfeff
  const text = (hasBom ? raw?.slice(1) : raw) ?? '{}\n'
  const errors: ParseError[] = []
  const config: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isPlainObject(config) || config.trustAll === true) {
    return
  }
  const { trustedDirectories: existing = [] } = config
  if (!Array.isArray(existing) || existing.some((entry) => typeof entry !== 'string')) {
    return
  }
  if (!existing.includes(trustedPath)) {
    const formattingOptions = { insertSpaces: true, tabSize: 2 }
    const edits =
      config.trustedDirectories === undefined
        ? modify(text, ['trustedDirectories'], [trustedPath], { formattingOptions })
        : modify(text, ['trustedDirectories', -1], trustedPath, { formattingOptions })
    const serialized = (hasBom ? '\uFEFF' : '') + applyEdits(text, edits)
    writeHooksJson(configFile, config, { preserveMode: true, defaultMode: 0o600, serialized })
  }
}
