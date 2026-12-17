import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { resolveRetrospectiveArchiveRoot } from './retrospective-archive'

/**
 * The evidence archive root a Task Workbench Deliver instruction may name
 * (issue #328, `worktree-delivery` §5).
 *
 * The deployment input is the same `<archive root>` the retrospective index
 * lives under, so this reads the same explicit env var
 * (`ORCA_RETROSPECTIVE_ARCHIVE_ROOT`) instead of adding a second name for one
 * directory. It is the only source considered here: the peer-compose policy's
 * `archiveRoot` names the *trial* archive root — a different directory — and
 * nothing falls back to a parent directory, a sibling checkout or the
 * workspace itself.
 *
 * "Verified" means absolute and an existing directory on this host. A relative
 * value is never resolved against the process cwd (that would be a guessed
 * path), and a missing one answers `null`, which the instruction reports as
 * "no archive root supplied" rather than handing the agent a path it cannot
 * use.
 */
export function resolveDeliveryArchiveRoot(
  env: NodeJS.ProcessEnv = process.env,
  isDirectory: (path: string) => boolean = defaultIsDirectory
): string | null {
  const root = resolveRetrospectiveArchiveRoot(env)
  if (root === null || !isAbsolute(root) || !isDirectory(root)) {
    return null
  }
  return root
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
