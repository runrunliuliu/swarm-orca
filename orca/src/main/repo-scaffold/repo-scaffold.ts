import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isENOENT } from '../ipc/filesystem-auth'
import {
  AGENTS_MD_SCAFFOLD,
  ORCA_YAML_SCAFFOLD,
  REQUIRED_AGENTS_MD_SECTIONS,
  SCAFFOLD_AGENTS_MD_PATH,
  SCAFFOLD_ORCA_YAML_PATH
} from './repo-scaffold-template'

export type RepoScaffoldWriteResult = {
  /** Repo-relative paths this call created. */
  created: string[]
  /** Repo-relative paths that already existed and were left untouched. */
  existing: string[]
}

export type RepoScaffoldDoctorReport = {
  agentsMd: 'missing' | 'present'
  orcaYaml: 'missing' | 'present'
  /** `missing` = no AGENTS.md (scaffold can generate); `incomplete` = present
   *  but lacks required sections; `ok` = all required sections present. */
  status: 'missing' | 'ok' | 'incomplete'
  missingSections: string[]
}

function scaffoldCandidates(includeOrcaYaml: boolean): { path: string; content: string }[] {
  const candidates = [{ path: SCAFFOLD_AGENTS_MD_PATH, content: AGENTS_MD_SCAFFOLD }]
  if (includeOrcaYaml) {
    candidates.push({ path: SCAFFOLD_ORCA_YAML_PATH, content: ORCA_YAML_SCAFFOLD })
  }
  return candidates
}

/** Write only absent scaffold files; existing files are never modified. */
export async function writeRepoScaffold(
  repoPath: string,
  options: { includeOrcaYaml?: boolean } = {}
): Promise<RepoScaffoldWriteResult> {
  const result: RepoScaffoldWriteResult = { created: [], existing: [] }
  for (const candidate of scaffoldCandidates(options.includeOrcaYaml !== false)) {
    try {
      // 'wx' fails on EEXIST, which is the non-destructive guarantee: a repo
      // that already has AGENTS.md or orca.yaml is never overwritten.
      await writeFile(join(repoPath, candidate.path), candidate.content, {
        encoding: 'utf-8',
        flag: 'wx'
      })
      result.created.push(candidate.path)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        result.existing.push(candidate.path)
      } else {
        throw error
      }
    }
  }
  return result
}

function agentsMdHeadings(content: string): Set<string> {
  const headings = new Set<string>()
  for (const line of content.split('\n')) {
    const match = line.match(/^##\s+(.+?)\s*$/)
    if (match) {
      headings.add(match[1])
    }
  }
  return headings
}

/** Read-only check of the scaffold contract against an existing repo. */
export async function inspectRepoScaffold(repoPath: string): Promise<RepoScaffoldDoctorReport> {
  const agentsMdPath = join(repoPath, SCAFFOLD_AGENTS_MD_PATH)
  const orcaYamlPath = join(repoPath, SCAFFOLD_ORCA_YAML_PATH)
  const [agentsMd, orcaYaml] = await Promise.all([
    readFile(agentsMdPath, 'utf-8').catch((error: unknown) => {
      if (isENOENT(error)) {
        return null
      }
      throw error
    }),
    readFile(orcaYamlPath, 'utf-8')
      .then(() => 'present' as const)
      .catch((error: unknown) => {
        if (isENOENT(error)) {
          return 'missing' as const
        }
        throw error
      })
  ])

  if (agentsMd === null) {
    return {
      agentsMd: 'missing',
      orcaYaml,
      status: 'missing',
      missingSections: []
    }
  }
  const headings = agentsMdHeadings(agentsMd)
  const missingSections = REQUIRED_AGENTS_MD_SECTIONS.filter((section) => !headings.has(section))
  return {
    agentsMd: 'present',
    orcaYaml,
    status: missingSections.length === 0 ? 'ok' : 'incomplete',
    missingSections: [...missingSections]
  }
}
