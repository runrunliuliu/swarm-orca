import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { isMissingPathError } from '../usage/usage-file-errors'

/**
 * CodeBuddy Code keeps one JSONL transcript per session under
 * `~/.codebuddy/projects/<encoded-cwd>/<session-id>.jsonl`, with subagent
 * transcripts at `<session-id>/subagents/agent-*.jsonl`. The bucket name is an
 * encoded cwd, but every record also carries its own `cwd`, so attribution
 * never decodes it.
 */
export function resolveCodebuddyProjectsDir(override?: string): string {
  return override?.trim() || join(homedir(), '.codebuddy', 'projects')
}

export type CodebuddySessionLogRef = {
  path: string
  /** Session the log belongs to: the file's own id, or the parent dir's for subagent logs. */
  sessionId: string
  isSubagent: boolean
}

async function listSubdirectories(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch (error) {
    if (isMissingPathError(error)) {
      return []
    }
    throw error
  }
}

async function listJsonlFiles(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => join(dirPath, entry.name))
  } catch (error) {
    if (isMissingPathError(error)) {
      return []
    }
    throw error
  }
}

/**
 * Lists every session and subagent log under the projects root, sorted by path
 * so ownership claims are deterministic.
 */
export async function listCodebuddySessionLogs(
  projectsDir = resolveCodebuddyProjectsDir()
): Promise<CodebuddySessionLogRef[]> {
  const logs: CodebuddySessionLogRef[] = []
  for (const bucket of await listSubdirectories(projectsDir)) {
    const bucketDir = join(projectsDir, bucket)
    for (const filePath of await listJsonlFiles(bucketDir)) {
      logs.push({
        path: filePath,
        sessionId: basename(filePath).replace(/\.jsonl$/, ''),
        isSubagent: false
      })
    }
    for (const sessionId of await listSubdirectories(bucketDir)) {
      for (const filePath of await listJsonlFiles(join(bucketDir, sessionId, 'subagents'))) {
        logs.push({ path: filePath, sessionId, isSubagent: true })
      }
    }
  }
  return logs.sort((left, right) => left.path.localeCompare(right.path))
}
