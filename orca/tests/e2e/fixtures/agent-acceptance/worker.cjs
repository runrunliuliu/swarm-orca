const { appendFileSync, existsSync } = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')

if (process.argv.includes('app-server')) {
  process.stderr.write("error: unrecognized subcommand 'app-server'\n")
  process.exit(2)
}

const directory = process.env.ORCA_ACCEPTANCE_FIXTURE
const terminal = process.env.ORCA_TERMINAL_HANDLE
const startedAt = Date.now()
let input = ''
let gate

process.stdout.write('\x1b]0;Codex Ready\x07OpenAI Codex\nmodel: e2e\ndirectory: e2e\n')
process.stdin.setRawMode(true)
process.stdin.on('data', (chunk) => {
  if (gate) {
    return
  }
  input += chunk
  if (!input.includes('\x1b[201~\r')) {
    return
  }
  const task = /Your task ID is: ([\w-]+)/.exec(input)?.[1]
  const dispatch = /--dispatch-id ([\w-]+)/.exec(input)?.[1]
  const job = /E2E JOB (alpha|beta) (succeeded|failed)/.exec(input)
  if (!task || !dispatch || !job || !terminal) {
    process.stderr.write('Invalid scripted Worker task or missing native identity\n')
    process.exit(2)
  }

  const [, label, outcome] = job
  const result = outcome === 'failed' ? 'input rejected' : label === 'alpha' ? 'sum 5' : 'sum 9'
  const facts = { terminal, task, dispatch, label, outcome, result, pid: process.pid, startedAt }
  appendFileSync(
    join(directory, 'worker-events.ndjson'),
    `${JSON.stringify({ ...facts, event: 'working' })}\n`
  )
  process.stdout.write(
    `\x1b]9999;{"state":"working","agentType":"codex"}\x07` +
      `\x1b]0;Codex Working\x07E2E working ${label}\n`
  )
  gate = setInterval(() => {
    if (!existsSync(join(directory, 'release-results'))) {
      return
    }
    clearInterval(gate)
    const sent = spawnSync(
      process.execPath,
      [
        process.env.ORCA_ACCEPTANCE_CLI,
        'orchestration',
        'send',
        '--type',
        'worker_done',
        '--from',
        terminal,
        '--task-id',
        task,
        '--dispatch-id',
        dispatch,
        '--outcome',
        outcome,
        '--subject',
        label,
        '--body',
        result,
        '--json'
      ],
      { env: { ...process.env, ORCA_DEV_CLI_INVOCATION: '1' }, encoding: 'utf8', timeout: 15_000 }
    )
    appendFileSync(
      join(directory, 'worker-events.ndjson'),
      `${JSON.stringify({
        ...facts,
        event: 'reported',
        finishedAt: Date.now(),
        exitCode: sent.status,
        stdout: sent.stdout,
        stderr: sent.stderr
      })}\n`
    )
    process.stdout.write(
      sent.status === 0 ? `E2E ${label} ${outcome}: ${result}\n` : 'E2E delivery failed\n'
    )
  }, 25)
})
process.stdin.resume()
