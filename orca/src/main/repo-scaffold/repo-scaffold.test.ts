import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { inspectRepoScaffold, writeRepoScaffold } from './repo-scaffold'
import {
  AGENTS_MD_SCAFFOLD,
  ORCA_YAML_SCAFFOLD,
  REQUIRED_AGENTS_MD_SECTIONS,
  SCAFFOLD_AGENTS_MD_PATH,
  SCAFFOLD_ORCA_YAML_PATH
} from './repo-scaffold-template'

let repoPath: string

beforeEach(async () => {
  repoPath = await mkdtemp(join(tmpdir(), 'repo-scaffold-'))
})

afterEach(async () => {
  await rm(repoPath, { recursive: true, force: true })
})

describe('scaffold templates', () => {
  it('covers the four required AGENTS.md sections without private paths', () => {
    for (const section of REQUIRED_AGENTS_MD_SECTIONS) {
      expect(AGENTS_MD_SCAFFOLD).toContain(`## ${section}`)
    }
    // The template ships into arbitrary business repos: it must not leak
    // swarm-orca internals, host state, or credential paths.
    expect(AGENTS_MD_SCAFFOLD).not.toMatch(/swarm\/|orca\//)
    expect(AGENTS_MD_SCAFFOLD).not.toMatch(/run_offline\.sh|auto_evolve|\.local\/share/)
    expect(ORCA_YAML_SCAFFOLD).not.toMatch(/swarm\/|orca\//)
  })
})

describe('writeRepoScaffold', () => {
  it('creates AGENTS.md and orca.yaml in an empty repo', async () => {
    const result = await writeRepoScaffold(repoPath)
    expect(result.created.sort()).toEqual([SCAFFOLD_AGENTS_MD_PATH, SCAFFOLD_ORCA_YAML_PATH])
    expect(result.existing).toEqual([])
    await expect(readFile(join(repoPath, SCAFFOLD_AGENTS_MD_PATH), 'utf-8')).resolves.toBe(
      AGENTS_MD_SCAFFOLD
    )
    await expect(readFile(join(repoPath, SCAFFOLD_ORCA_YAML_PATH), 'utf-8')).resolves.toBe(
      ORCA_YAML_SCAFFOLD
    )
  })

  it('never overwrites existing files', async () => {
    const custom = '# My own AGENTS.md\n'
    await writeFile(join(repoPath, SCAFFOLD_AGENTS_MD_PATH), custom, 'utf-8')
    await writeFile(join(repoPath, SCAFFOLD_ORCA_YAML_PATH), 'scripts: {}\n', 'utf-8')

    const result = await writeRepoScaffold(repoPath)
    expect(result.created).toEqual([])
    expect(result.existing.sort()).toEqual([SCAFFOLD_AGENTS_MD_PATH, SCAFFOLD_ORCA_YAML_PATH])
    await expect(readFile(join(repoPath, SCAFFOLD_AGENTS_MD_PATH), 'utf-8')).resolves.toBe(custom)
  })

  it('skips orca.yaml when includeOrcaYaml is false', async () => {
    const result = await writeRepoScaffold(repoPath, { includeOrcaYaml: false })
    expect(result.created).toEqual([SCAFFOLD_AGENTS_MD_PATH])
    await expect(
      readFile(join(repoPath, SCAFFOLD_ORCA_YAML_PATH), 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('inspectRepoScaffold', () => {
  it('reports missing when AGENTS.md is absent', async () => {
    const report = await inspectRepoScaffold(repoPath)
    expect(report.status).toBe('missing')
    expect(report.agentsMd).toBe('missing')
    expect(report.missingSections).toEqual([])
  })

  it('reports ok for the scaffold template', async () => {
    await writeRepoScaffold(repoPath)
    const report = await inspectRepoScaffold(repoPath)
    expect(report.status).toBe('ok')
    expect(report.agentsMd).toBe('present')
    expect(report.orcaYaml).toBe('present')
    expect(report.missingSections).toEqual([])
  })

  it('reports incomplete with the missing sections and does not modify the file', async () => {
    const partial = '# AGENTS.md\n\n## Verification\n\n- test: `pnpm test`\n'
    await writeFile(join(repoPath, SCAFFOLD_AGENTS_MD_PATH), partial, 'utf-8')

    const report = await inspectRepoScaffold(repoPath)
    expect(report.status).toBe('incomplete')
    expect(report.missingSections).toEqual([
      'Project & Layout',
      'Setup & Environment',
      'Guardrails'
    ])
    await expect(readFile(join(repoPath, SCAFFOLD_AGENTS_MD_PATH), 'utf-8')).resolves.toBe(partial)
  })

  it('does not count deeper headings as required sections', async () => {
    const content =
      '## Project & Layout\n\n## Setup & Environment\n\n## Guardrails\n\n### Verification\n'
    await writeFile(join(repoPath, SCAFFOLD_AGENTS_MD_PATH), content, 'utf-8')
    const report = await inspectRepoScaffold(repoPath)
    // `### Verification` must not satisfy the `## Verification` requirement.
    expect(report.status).toBe('incomplete')
    expect(report.missingSections).toEqual(['Verification'])
  })
})
