// Ask the *real* Orca launch resolver what a `worker-start` would report for one launch pin.
//
// The Runner's controller talks to the version-matched CLI, and the CLI answers with a
// `launch: {requested, effective}` receipt that the runtime derived from its own per-agent/model
// catalog. An offline test that wants to know what that receipt really is must not retype it, so
// this script loads the resolver module from `orca/src` and prints the receipt it produces.
//
// Usage: node resolve-worker-launch.mjs <orca-root> <agent> <model> [effort] [backendVariant]
//
// Exit codes: 0 receipt on stdout, 3 the resolver refused (reason on stdout as
// `{"refused": {...}}`), 4 the harness itself failed (stderr). Node needs its TypeScript transform
// because the source tree uses parameter properties; a Node without it exits 4 and the test skips.

import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

const [orcaRoot, agent, model, effort, backendVariant] = process.argv.slice(2)
if (!orcaRoot || !agent || !model) {
  process.stderr.write('usage: resolve-worker-launch.mjs <orca-root> <agent> <model> [effort] [variant]\n')
  process.exit(4)
}

register('./ts-extension-hooks.mjs', import.meta.url)

const moduleUrl = pathToFileURL(
  `${orcaRoot}/src/main/runtime/rpc/methods/orchestration/worker/worker-launch-preferences.ts`
).href

try {
  const { resolveWorkerLaunchPreferences } = await import(moduleUrl)
  const selection = {
    agent,
    model,
    ...(effort ? { effort } : {}),
    ...(backendVariant ? { backendVariant } : {})
  }
  const resolved = resolveWorkerLaunchPreferences(selection)
  process.stdout.write(JSON.stringify(resolved.receipt) + '\n')
} catch (error) {
  if (error?.name === 'OrchestrationError' || typeof error?.code === 'string') {
    process.stdout.write(
      JSON.stringify({ refused: { code: error.code, message: String(error.message) } }) + '\n'
    )
    process.exit(3)
  }
  process.stderr.write(String(error?.stack || error) + '\n')
  process.exit(4)
}
