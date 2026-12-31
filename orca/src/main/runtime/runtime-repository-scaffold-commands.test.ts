import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Repo } from '../../shared/repo-types'
import { RuntimeRepositoryScaffoldCommands } from './runtime-repository-scaffold-commands'

function makeRepo(path: string, overrides: Partial<Repo> = {}): Repo {
  return {
    id: 'repo-1',
    path,
    displayName: 'repo',
    badgeColor: '#000000',
    addedAt: 0,
    kind: 'git',
    ...overrides
  }
}

describe('RuntimeRepositoryScaffoldCommands', () => {
  let repoPath: string

  beforeEach(async () => {
    repoPath = await mkdtemp(join(tmpdir(), 'repo-scaffold-cmd-'))
  })

  afterEach(async () => {
    await rm(repoPath, { recursive: true, force: true })
  })

  function commandsFor(repo: Repo): RuntimeRepositoryScaffoldCommands {
    return new RuntimeRepositoryScaffoldCommands({
      resolveRepo: async (selector) => {
        expect(selector).toBe('id:repo-1')
        return repo
      }
    })
  }

  it('scaffoldRepo writes the template files into a local repo', async () => {
    const commands = commandsFor(makeRepo(repoPath))
    const result = await commands.scaffoldRepo('id:repo-1')
    expect(result).toEqual({
      status: 'written',
      created: ['AGENTS.md', 'orca.yaml'],
      existing: []
    })
    await expect(readFile(join(repoPath, 'AGENTS.md'), 'utf-8')).resolves.toContain(
      '## Verification'
    )
  })

  it('scaffoldRepo honors includeOrcaYaml=false', async () => {
    const commands = commandsFor(makeRepo(repoPath))
    const result = await commands.scaffoldRepo('id:repo-1', { includeOrcaYaml: false })
    expect(result).toMatchObject({ status: 'written', created: ['AGENTS.md'] })
  })

  it('scaffoldRepo reports SSH-connected repos as unsupported', async () => {
    const commands = commandsFor(makeRepo(repoPath, { connectionId: 'ssh-1' }))
    const result = await commands.scaffoldRepo('id:repo-1')
    expect(result.status).toBe('unsupported')
  })

  it('doctorRepoScaffold distinguishes missing, ok and incomplete', async () => {
    const commands = commandsFor(makeRepo(repoPath))
    await expect(commands.doctorRepoScaffold('id:repo-1')).resolves.toMatchObject({
      status: 'missing'
    })

    await commands.scaffoldRepo('id:repo-1')
    await expect(commands.doctorRepoScaffold('id:repo-1')).resolves.toMatchObject({
      status: 'ok'
    })

    await writeFile(join(repoPath, 'AGENTS.md'), '# Custom\n\n## Verification\n', 'utf-8')
    const report = await commands.doctorRepoScaffold('id:repo-1')
    expect(report).toMatchObject({
      status: 'incomplete',
      missingSections: ['Project & Layout', 'Setup & Environment', 'Guardrails']
    })
  })

  it('doctorRepoScaffold reports SSH-connected repos as unsupported', async () => {
    const commands = commandsFor(makeRepo(repoPath, { connectionId: 'ssh-1' }))
    const result = await commands.doctorRepoScaffold('id:repo-1')
    expect(result.status).toBe('unsupported')
  })
})
