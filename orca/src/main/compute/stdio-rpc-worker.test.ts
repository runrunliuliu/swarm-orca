import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StdioRpcWorker } from './stdio-rpc-worker'
import type { ComputeStdioRpcEvent } from './stdio-rpc-protocol'
import type { ComputeProviderEntry } from './provider-registry'

// Fake serveCommand: NDJSON JSON-RPC 2.0 server. `method` selects behavior;
// every ok result carries the child pid so tests can prove process reuse.
const FIXTURE = `let buf = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n"); }
function ok(data) { return { ok: true, data }; }
function handle(msg) {
  const { id, method, params } = msg;
  if (method === "down") { process.exit(1); }
  if (method === "run" && params?.hang) { return; }
  if (method === "job" && params?.event) {
    send({ method: "event", params: { type: "job.log", chunk: "tick" } });
    send({ id, result: ok({ pid: process.pid, method, params }) });
    return;
  }
  send({ id, result: ok({ pid: process.pid, method, params }) });
}
`

let dir: string
let script: string
let marker: string

function entry(idleShutdownSeconds = 300): ComputeProviderEntry {
  return {
    id: 'fake',
    dir,
    manifestPath: join(dir, 'provider.json'),
    manifest: {
      schemaVersion: 1,
      id: 'fake',
      displayName: 'Fake',
      transport: 'stdio-rpc',
      command: ['node', './adapter.mjs'],
      serveCommand: ['node', script],
      idleShutdownSeconds
    }
  }
}

function spawns(): number {
  return existsSync(marker) ? readFileSync(marker, 'utf-8').trim().split('\n').filter(Boolean).length : 0
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stdio-rpc-worker-'))
  script = join(dir, 'serve.mjs')
  marker = join(dir, 'spawns.log')
  writeFileSync(script, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "spawn\\n");\n${FIXTURE}`)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('StdioRpcWorker', () => {
  it('spawns lazily on first call and reuses one process for concurrent calls', async () => {
    const worker = new StdioRpcWorker({ entry: entry(), idleShutdownMs: undefined })
    try {
      expect(spawns()).toBe(0)
      const [a, b] = await Promise.all([
        worker.call('list', { n: 1 }),
        worker.call('list', { n: 2 })
      ])
      expect(a.ok && b.ok).toBe(true)
      const pidA = (a as { data: { pid: number } }).data.pid
      const pidB = (b as { data: { pid: number } }).data.pid
      expect(pidA).toBe(pidB)
      expect(spawns()).toBe(1)
    } finally {
      await worker.dispose()
    }
  })

  it('routes provider event notifications to listeners', async () => {
    const worker = new StdioRpcWorker({ entry: entry() })
    const events: ComputeStdioRpcEvent[] = []
    worker.onEvent((event) => events.push(event))
    try {
      const response = await worker.call('job', { event: true })
      expect(response.ok).toBe(true)
      await sleep(20)
      expect(events).toEqual([{ type: 'job.log', chunk: 'tick' }])
    } finally {
      await worker.dispose()
    }
  })

  it('rejects in-flight calls when the worker crashes and respawns on the next call', async () => {
    const worker = new StdioRpcWorker({ entry: entry() })
    try {
      await worker.call('list', {})
      const died = await worker.call('down', {})
      // 'die' exits the process; the pending request fails closed.
      expect(died.ok).toBe(false)
      const after = await worker.call('list', {})
      expect(after.ok).toBe(true)
      expect(spawns()).toBe(2)
    } finally {
      await worker.dispose()
    }
  })

  it('times out a hung request without killing the worker', async () => {
    const worker = new StdioRpcWorker({ entry: entry(), requestTimeoutMs: 150 })
    try {
      const hung = await worker.call('run', { hang: true }, { timeoutMs: 150 })
      expect(hung.ok).toBe(false)
      if (!hung.ok) {
        expect(hung.error.code).toBe('TIMEOUT')
      }
      const alive = await worker.call('list', {})
      expect(alive.ok).toBe(true)
      expect(spawns()).toBe(1)
    } finally {
      await worker.dispose()
    }
  })

  it('exits after idleShutdownMs of silence and respawns lazily', async () => {
    const worker = new StdioRpcWorker({ entry: entry(300), idleShutdownMs: 120 })
    try {
      const first = await worker.call('list', {})
      expect(first.ok).toBe(true)
      await sleep(500)
      const second = await worker.call('list', {})
      expect(second.ok).toBe(true)
      expect(spawns()).toBe(2)
    } finally {
      await worker.dispose()
    }
  })

  it('dispose kills the child and fails later calls closed', async () => {
    const worker = new StdioRpcWorker({ entry: entry() })
    await worker.call('list', {})
    await worker.dispose()
    const response = await worker.call('list', {})
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('PROVIDER_UNAVAILABLE')
    }
  })

  it('returns PROVIDER_UNAVAILABLE when serveCommand cannot be spawned', async () => {
    const bad = entry()
    bad.manifest = { ...bad.manifest, serveCommand: ['definitely-not-a-real-binary-xyz'] }
    const worker = new StdioRpcWorker({ entry: bad })
    try {
      const response = await worker.call('list', {})
      expect(response.ok).toBe(false)
      if (!response.ok) {
        expect(response.error.code).toBe('PROVIDER_UNAVAILABLE')
        expect(worker.lastFailureWasSpawn).toBe(true)
      }
    } finally {
      await worker.dispose()
    }
  })
})
