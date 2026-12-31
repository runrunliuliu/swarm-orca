import { it, expect, beforeEach, afterEach } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ADAPTER = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../examples/compute/colab/adapter.mjs'
)

let workDir
let upstreamLog

// Fake upstream: records argv, emits canned JSON per subcommand.
const FAKE_UPSTREAM = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const log = process.env.FAKE_UPSTREAM_LOG;
if (log) appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n");
const [cmd, ...rest] = process.argv.slice(2).filter((a) => a !== "--json");
const scenario = process.env.FAKE_UPSTREAM_SCENARIO || "ok";
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
if (scenario === "service-disabled" && cmd === "up") {
  out({ ok: false, error: "Colab API POST /v1beta/runtimes failed (403): {\\"error\\":{\\"status\\":\\"SERVICE_DISABLED\\"}}" });
  process.exit(1);
}
if (scenario === "reauth" && cmd === "doctor") {
  out({ ok: false, error: "token refresh failed", code: "OAUTH_REAUTH_REQUIRED", reauthRequired: true });
  process.exit(1);
}
if (scenario === "auth-false" && cmd === "auth") {
  out({ ok: true, authenticated: false });
  process.exit(0);
} else if (scenario === "up-no-name" && cmd === "up") {
  out({ id: "internal-1", state: "active" });
  process.exit(0);
} else if (scenario === "job-no-id" && cmd === "job" && rest[0] === "submit") {
  out({ ok: true, task: { status: "running" } });
  process.exit(0);
} else if (scenario === "no-json" && cmd === "status") {
  process.stdout.write("plain text, no json\\n");
  process.exit(0);
} else if (scenario === "list-nameless" && cmd === "status") {
  out({ sessions: [{ providerSessionId: "ghost-no-name", state: "active" }] });
  process.exit(0);
}
if (cmd === "up") out({ name: "orca-colab-sess1", gpu: { name: "T4" }, state: "active", createdAt: "2026-01-01T00:00:00Z", cuPerHour: 3.4 });
else if (cmd === "status") out({ sessions: [{ name: "orca-colab-sess1", gpu: { name: "T4" }, state: "active", createdAt: "2026-01-01T00:00:00Z" }] });
else if (cmd === "down") out({ ok: true, released: true, sessions: [] });
else if (cmd === "sync") out({ ok: true, session: "orca-colab-sess1", remoteRoot: "/content/ws", method: "jupyter" });
else if (cmd === "run") out({ ok: true, session: "orca-colab-sess1", exitCode: 0, stdout: "hello", stderr: "" });
else if (cmd === "job" && rest[0] === "submit") out({ ok: true, task: { id: "t1", status: "running", sessionName: "orca-colab-sess1", command: ["python", "train.py"] } });
else if (cmd === "job" && rest[0] === "ls" && process.env.FAKE_UPSTREAM_SCENARIO === "job-done") out({ tasks: [{ id: "t1", status: "succeeded", sessionName: "orca-colab-sess1" }] });
else if (cmd === "job" && rest[0] === "ls") out({ tasks: [{ id: "t1", status: "running", sessionName: "orca-colab-sess1" }] });
else if (cmd === "job" && rest[0] === "logs") out({ ok: true, task: { id: "t1" }, output: "log-line", totalBytes: 8, truncated: false });
else if (cmd === "job" && rest[0] === "stop") out({ ok: true, task: { id: "t1", status: "stopped" } });
else if (cmd === "job" && rest[0] === "wait") out({ tasks: [{ id: "t1", status: "succeeded" }] });
else if (cmd === "pull") out({ ok: true, session: "orca-colab-sess1", remotePath: "/r", localPath: "/l", method: "jupyter" });
else if (cmd === "credits") out({ estimatedBalanceCu: 12.5, estimatedMonthlyUsedCu: 3, budgetCu: 100, lastCalibratedAt: "2026-01-01T00:00:00Z", estimatedBurnCuPerHour: 3.4, estimatedHoursRemaining: 3.6, calibrationAgeSeconds: 60, approximate: true });
else if (cmd === "auth") out({ authenticated: true, account: "me@example.com" });
else if (cmd === "doctor") out({ ok: true, checks: [{ name: "node", ok: true }] });
else out({ ok: true });
`

function runAdapter(action, params, env = {}) {
  const result = spawnSync(process.execPath, [ADAPTER, action, '--json'], {
    input: JSON.stringify(params),
    encoding: 'utf-8',
    env: { ...process.env, ORCA_COLAB_ADAPTER_UPSTREAM: upstreamCli, FAKE_UPSTREAM_LOG: upstreamLog, ...env }
  })
  const lines = result.stdout.trim().split('\n').filter(Boolean)
  return { code: result.status, envelope: lines.length ? JSON.parse(lines.at(-1)) : null, stderr: result.stderr }
}

let upstreamCli

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'colab-adapter-'))
  upstreamLog = join(workDir, 'argv.log')
  upstreamCli = join(workDir, 'fake-upstream.mjs')
  writeFileSync(upstreamCli, FAKE_UPSTREAM)
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

function upstreamArgv() {
  return readFileSync(upstreamLog, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
}

it('capabilities answers statically without touching upstream', () => {
  const { envelope } = runAdapter('capabilities', {})
  expect(envelope.ok).toBe(true)
  expect(envelope.data.id).toBe('colab')
  expect(envelope.data.tiers.map((t) => t.id)).toContain('T4')
  expect(() => upstreamArgv()).toThrow()
})

it('up maps tier/name to upstream argv and returns the authoritative .name', () => {
  const { envelope } = runAdapter('up', { tier: 'T4', name: 'smoke' })
  expect(envelope.ok).toBe(true)
  expect(envelope.data.providerSessionId).toBe('orca-colab-sess1')
  expect(envelope.data.tier).toBe('T4')
  expect(upstreamArgv()[0]).toEqual(['up', '--gpu', 'T4', '--name', 'smoke', '--json'])
})

it('list normalizes upstream sessions and down strips to a release envelope', () => {
  const list = runAdapter('list', {})
  expect(list.envelope.ok).toBe(true)
  expect(list.envelope.data[0].providerSessionId).toBe('orca-colab-sess1')
  expect(upstreamArgv()[0]).toEqual(['status', '--json'])

  const down = runAdapter('down', { providerSessionId: 'orca-colab-sess1' })
  expect(down.envelope).toEqual({ ok: true, data: { released: true, state: 'stopped', upstream: { ok: true, released: true, sessions: [] } } })
  expect(upstreamArgv()[1]).toEqual(['down', '--session', 'orca-colab-sess1', '--json'])
})

it('sync/run/pull forward session and paths to the matching upstream commands', () => {
  runAdapter('sync', { providerSessionId: 's1', localPath: '/w', remotePath: '/remote' })
  runAdapter('run', { providerSessionId: 's1', command: 'nvidia-smi', cwd: '/content' })
  runAdapter('pull', { providerSessionId: 's1', remotePath: '/r/out', localPath: '/l/out' })
  const argv = upstreamArgv()
  expect(argv[0]).toEqual(['sync', '--session', 's1', '--to', '/remote', '/w', '--json'])
  expect(argv[1]).toEqual(['run', '--session', 's1', '--cwd', '/content', '--json', '--', 'nvidia-smi'])
  expect(argv[2]).toEqual(['pull', '--session', 's1', '/r/out', '/l/out', '--json'])
})

it('job ops map to upstream job subcommands', () => {
  runAdapter('job', { op: 'submit', providerSessionId: 's1', command: 'python train.py' })
  runAdapter('job', { op: 'list', providerSessionId: 's1' })
  runAdapter('job', { op: 'logs', providerSessionId: 's1', jobId: 't1' })
  runAdapter('job', { op: 'stop', providerSessionId: 's1', jobId: 't1' })
  const argv = upstreamArgv()
  expect(argv[0].slice(0, 2)).toEqual(['job', 'submit'])
  expect(argv[1]).toEqual(['job', 'ls', '--session', 's1', '--json'])
  expect(argv[2]).toEqual(['job', 'logs', 't1', '--json'])
  expect(argv[3]).toEqual(['job', 'stop', 't1', '--json'])
})

it('job wait polls job ls until the task reaches a terminal state', () => {
  const { envelope } = runAdapter(
    'job',
    { op: 'wait', providerSessionId: 's1', jobId: 't1', timeoutSec: 30 },
    { FAKE_UPSTREAM_SCENARIO: 'job-done' }
  )
  expect(envelope.ok).toBe(true)
  expect(envelope.data.status).toBe('succeeded')
})

it('quota maps credits estimates onto the unified quota shape', () => {
  const { envelope } = runAdapter('quota', {})
  expect(envelope.ok).toBe(true)
  expect(envelope.data).toMatchObject({
    provider: 'colab',
    unit: 'CCU',
    remaining: 12.5,
    used: 3,
    limit: 100,
    estimated: true
  })
  expect(upstreamArgv()[0]).toEqual(['credits', '--json'])
})

it('maps SERVICE_DISABLED to a dedicated error with remediation', () => {
  const { envelope } = runAdapter('up', { tier: 'T4' }, { FAKE_UPSTREAM_SCENARIO: 'service-disabled' })
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('SERVICE_DISABLED')
  expect(envelope.error.remediation).toContain('colaboratory.googleapis.com')
})

it('maps upstream reauth payloads to AUTH_REQUIRED', () => {
  const { envelope } = runAdapter('doctor', {}, { FAKE_UPSTREAM_SCENARIO: 'reauth' })
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('AUTH_REQUIRED')
  expect(envelope.error.authRequired).toBe(true)
})

it('fails closed when the upstream checkout is missing', () => {
  rmSync(upstreamCli)
  const { envelope } = runAdapter('doctor', {})
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('PROVIDER_UNAVAILABLE')
})

it('doctor reports unauthenticated even when upstream auth returns ok:true', () => {
  const { envelope } = runAdapter('doctor', {}, { FAKE_UPSTREAM_SCENARIO: 'auth-false' })
  expect(envelope.ok).toBe(true)
  expect(envelope.data.ready).toBe(false)
  expect(envelope.data.authStatus.authenticated).toBe(false)
})

it('up fails INVALID_RESPONSE when the upstream payload has no session name', () => {
  const { envelope } = runAdapter('up', { tier: 'T4' }, { FAKE_UPSTREAM_SCENARIO: 'up-no-name' })
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('INVALID_RESPONSE')
})

it('job submit fails INVALID_RESPONSE when the upstream payload has no job id', () => {
  const { envelope } = runAdapter(
    'job',
    { op: 'submit', providerSessionId: 's1', command: 'python train.py' },
    { FAKE_UPSTREAM_SCENARIO: 'job-no-id' }
  )
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('INVALID_RESPONSE')
})

it('list fails INVALID_RESPONSE when upstream exits 0 without JSON', () => {
  const { envelope } = runAdapter('list', {}, { FAKE_UPSTREAM_SCENARIO: 'no-json' })
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('INVALID_RESPONSE')
})

it('list drops sessions that lack an authoritative .name', () => {
  const { envelope } = runAdapter('list', {}, { FAKE_UPSTREAM_SCENARIO: 'list-nameless' })
  expect(envelope.ok).toBe(true)
  expect(envelope.data).toEqual([])
})

it('sync rejects excludes instead of silently ignoring them', () => {
  const { envelope } = runAdapter('sync', {
    providerSessionId: 's1',
    localPath: '/w',
    excludes: ['.env', 'secrets/']
  })
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('ACTION_NOT_SUPPORTED')
  expect(existsSync(upstreamLog)).toBe(false)
})

it('sync rejects a non-array excludes value before any upstream call', () => {
  const { envelope } = runAdapter('sync', {
    providerSessionId: 's1',
    localPath: '/w',
    excludes: '*.env'
  })
  expect(envelope.ok).toBe(false)
  expect(envelope.error.code).toBe('INVALID_RESPONSE')
  expect(existsSync(upstreamLog)).toBe(false)
})

// Fake upstream with an exported main(): the --serve in-process path imports
// it once and calls main() per request instead of spawning per call.
const FAKE_UPSTREAM_MAIN = `import { appendFileSync } from "node:fs";
export async function main(argv, overrides = {}) {
  const log = process.env.FAKE_UPSTREAM_LOG;
  if (log) appendFileSync(log, JSON.stringify(argv) + "\\n");
  const stdout = overrides.stdout ?? process.stdout;
  const cmd = argv.find((a) => !a.startsWith("-"));
  const payload = cmd === "status"
    ? { sessions: [{ name: "orca-colab-sess1", state: "active" }] }
    : cmd === "up"
      ? { name: "orca-colab-sess1", gpu: { name: "T4" }, state: "active" }
      : { ok: true };
  stdout.write(JSON.stringify(payload) + "\\n");
  return 0;
}
`

/** Spawn `adapter.mjs --serve`, run requests over NDJSON JSON-RPC, kill it. */
async function runServe(requests, env = {}) {
  const child = spawn(process.execPath, [ADAPTER, '--serve'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ORCA_COLAB_ADAPTER_UPSTREAM: upstreamCli,
      FAKE_UPSTREAM_LOG: upstreamLog,
      ...env
    }
  })
  let buffer = ''
  const responses = []
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim()) {
        const message = JSON.parse(line)
        // Importing a fake upstream without a main-guard prints one stray
        // line; only JSON-RPC frames belong to the protocol.
        if (message && message.jsonrpc === '2.0' && 'id' in message) responses.push(message)
      }
    }
  })
  for (const [id, method, params] of requests) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  }
  const deadline = Date.now() + 15_000
  while (responses.length < requests.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  child.kill('SIGKILL')
  await new Promise((resolve) => child.once('close', resolve))
  return responses
}

it('--serve answers NDJSON JSON-RPC requests with the oneshot envelopes', async () => {
  const responses = await runServe([
    [1, 'capabilities', {}],
    [2, 'up', { tier: 'T4', name: 'smoke' }],
    [3, 'list', {}]
  ])
  expect(responses).toHaveLength(3)
  expect(responses[0].result.ok).toBe(true)
  expect(responses[0].result.data.id).toBe('colab')
  expect(responses[1].result.data.providerSessionId).toBe('orca-colab-sess1')
  expect(responses[2].result.data[0].providerSessionId).toBe('orca-colab-sess1')
  // The spawn-fallback upstream saw one process per call (the import-time
  // evaluation logs a bare ['--serve'] argv entry first).
  const argv = upstreamArgv().filter((args) => args[0] !== '--serve')
  expect(argv[0]).toEqual(['up', '--gpu', 'T4', '--name', 'smoke', '--json'])
  expect(argv[1]).toEqual(['status', '--json'])
})

it('--serve imports an upstream exporting main() and reuses it in-process', async () => {
  writeFileSync(upstreamCli, FAKE_UPSTREAM_MAIN)
  const responses = await runServe([
    [1, 'up', { tier: 'T4' }],
    [2, 'list', {}]
  ])
  expect(responses).toHaveLength(2)
  expect(responses[0].result.data.providerSessionId).toBe('orca-colab-sess1')
  expect(responses[1].result.data[0].providerSessionId).toBe('orca-colab-sess1')
  // In-process calls still record argv, proving main() ran inside the adapter.
  const argv = upstreamArgv().filter((args) => args[0] !== 'up' || args.includes('--json'))
  expect(argv.some((args) => args.includes('up'))).toBe(true)
  expect(argv.some((args) => args.includes('status'))).toBe(true)
})
