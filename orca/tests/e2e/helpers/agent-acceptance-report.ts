import { mkdir, writeFile } from 'node:fs/promises'
import { writeEvidencePackage, type CaseResult } from './sim-remote/evidence-package'

const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

export type AcceptanceCheckpoint = {
  name: string
  file: string
  sha256: string
  at: number
  nativeRefs: string[]
}

export function renderAcceptanceReport(input: {
  scenario: string
  result: 'PASS' | 'FAIL' | 'BLOCKED'
  checkpoints: AcceptanceCheckpoint[]
  problem: string
}): string {
  const images = input.checkpoints
    .map(({ name, file, at, nativeRefs }) => {
      if (!/^\d{2}-scenario-[a-z0-9-]+\.png$/.test(file)) {
        throw new Error('Checkpoint image path is outside the report contract')
      }
      return `<figure><img src="${file}" alt="${escapeHtml(name)}"><figcaption>${escapeHtml(name)} · ${new Date(at).toISOString()} · ${escapeHtml(nativeRefs.join(', '))}</figcaption></figure>`
    })
    .join('\n')
  return `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'">
<title>Orca Agent acceptance</title>
<style>body{max-width:72rem;margin:2rem auto;padding:0 1rem;font:1rem system-ui}img{width:100%;height:auto}figure{margin:1.5rem 0}figcaption{overflow-wrap:anywhere}</style>
<h1>${escapeHtml(input.scenario)} · ${input.result === 'PASS' ? 'PARTIAL' : input.result}</h1>
<p>Automated behavior and runtime checks: ${input.result}. Independent visual review: NOT_RUN.</p>
<p>${escapeHtml(input.problem)}</p>
<p><a href="manifest.json">Manifest</a> · <a href="facts.json">Runtime facts</a></p>
${images}
</html>\n`
}

export async function publishAcceptanceAttempt(input: {
  scenario: string
  slug: string
  command: string
  status: CaseResult
  verdict: 'PASS' | 'FAIL' | 'BLOCKED'
  problem: string
  facts: Record<string, unknown>
  checkpoints: AcceptanceCheckpoint[]
  traceDirectory: string
}): Promise<void> {
  const frames = `pr-evidence/${input.slug}-frames`
  await mkdir(frames, { recursive: true })
  const facts = `${frames}/facts.json`
  const html = `${frames}/index.html`
  await writeFile(
    facts,
    JSON.stringify({ ...input.facts, checkpoints: input.checkpoints }, null, 2)
  )
  await writeFile(
    html,
    renderAcceptanceReport({
      scenario: input.scenario,
      result: input.verdict,
      checkpoints: input.checkpoints,
      problem: input.problem
    })
  )
  await writeEvidencePackage({
    slug: input.slug,
    lane: 'B',
    issue: 62,
    command: input.command,
    project: 'electron-headless',
    retries: 0,
    redaction: {
      applied: false,
      what: 'Local synthetic fixture. Runtime IDs and paths are private.'
    },
    notCaptured: [
      'Independent visual assessment',
      'Continuous interaction recording',
      'Real model behavior'
    ],
    runs: [
      {
        attempt: input.slug,
        trigger: 'explicit invocation',
        retries: 0,
        internalReruns: [],
        traceDirectory: input.traceDirectory
      }
    ],
    cases: [
      {
        name: input.scenario,
        result: input.status,
        verdict: input.verdict === 'PASS' ? 'PARTIAL' : input.verdict,
        automated: input.verdict,
        visual: 'NOT_RUN',
        note: input.problem
      }
    ],
    artefacts: [
      ...input.checkpoints.map(({ file, name }) => ({
        file: `pr-evidence/${input.slug}-frames/${file}`,
        what: name
      })),
      { file: facts, what: 'Attempt runtime facts' },
      { file: html, what: 'Offline report' }
    ]
  })
}
