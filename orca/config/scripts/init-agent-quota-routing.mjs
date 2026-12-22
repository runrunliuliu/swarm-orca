#!/usr/bin/env node
/**
 * Generates `<userData>/agent-quota-routing.json` by inspecting local agent model configs
 * (Codex, Antigravity, Devin, CodeBuddy, Trae, Pi). Reads only model IDs and provider keys.
 *
 * --force refreshes discovery while retaining per-pool admission and budget policy.
 * Usage:
 *   node config/scripts/init-agent-quota-routing.mjs [--dry-run] [--force | --merge-codex | --merge-trae] [--out <path>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')

function defaultOrcaUserDataDir() {
  const home = homedir()
  if (platform() === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Orca')
  }
  if (platform() === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Orca')
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Orca')
}

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const force = args.includes('--force')
// Replaces the Codex set, including removal of obsolete profiles. Preview with --dry-run.
const mergeCodex = args.includes('--merge-codex')
// Same scoped refresh for Trae: existing pools/candidates and hand-tuned fields survive.
const mergeTrae = args.includes('--merge-trae')
if (mergeCodex && mergeTrae) {
  throw new Error('--merge-codex and --merge-trae are mutually exclusive')
}
const outIdx = args.indexOf('--out')
if (outIdx !== -1 && (!args[outIdx + 1] || args[outIdx + 1].startsWith('--'))) {
  throw new Error('--out requires a path')
}
const outPath =
  outIdx !== -1 && args[outIdx + 1]
    ? args[outIdx + 1]
    : join(defaultOrcaUserDataDir(), 'agent-quota-routing.json')

const built = esbuild.buildSync({
  entryPoints: [join(process.cwd(), 'src/main/quota-routing/routing-config-generator.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false
})

const moduleExports = {}
const fn = new Function('require', 'exports', 'module', built.outputFiles[0].text)
const mod = { exports: moduleExports }
fn(require, moduleExports, mod)

if ((mergeCodex || mergeTrae) && (force || !existsSync(outPath))) {
  throw new Error('--merge-codex/--merge-trae requires an existing file and cannot be used with --force')
}
const generated = mod.exports.generateAgentQuotaRoutingConfig({ codexOnly: mergeCodex })
const config = mergeCodex
  ? mod.exports.mergeCodexRoutingConfig(JSON.parse(readFileSync(outPath, 'utf8')), generated)
  : mergeTrae
    ? mod.exports.mergeTraeRoutingConfig(JSON.parse(readFileSync(outPath, 'utf8')), generated)
    : force && existsSync(outPath)
      ? mod.exports.preservePoolAdmission(JSON.parse(readFileSync(outPath, 'utf8')), generated)
      : generated
const jsonText = `${JSON.stringify(config, null, 2)}\n`

if (dryRun) {
  process.stdout.write(jsonText)
  process.exit(0)
}

if (existsSync(outPath) && !force && !mergeCodex && !mergeTrae) {
  console.error(`Refusing to overwrite existing file: ${outPath} (pass --force to overwrite)`)
  process.exit(1)
}

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, jsonText, 'utf-8')
console.log(
  `Wrote ${outPath} (${config.pools.length} pools, ${config.candidates.length} candidates)`
)
