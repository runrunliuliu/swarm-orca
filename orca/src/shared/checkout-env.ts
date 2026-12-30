import { resolve, win32 } from 'node:path'
import { runProcess } from './child-process/run-process'
import { splitWorktreeId } from './worktree/id'

/** Compute launch facts on the PTY host, after inherited and caller env have merged. */
export async function applyCheckoutEnv(
  env: Record<string, string>,
  cwd: string,
  worktreeId: string | undefined,
  shell: string
): Promise<void> {
  delete env.ORCA_CHECKOUT_KIND
  delete env.ORCA_REPO_ID
  const repoId = worktreeId && splitWorktreeId(worktreeId)?.repoId
  if (repoId) {
    env.ORCA_REPO_ID = repoId
  }
  // A Windows host cannot classify a guest cwd with its own Git.
  if (process.platform === 'win32' && /^wsl(?:\.exe)?$/i.test(win32.basename(shell))) {
    return
  }
  try {
    const gitEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C' }
    delete gitEnv.GIT_DIR
    delete gitEnv.GIT_COMMON_DIR
    delete gitEnv.GIT_WORK_TREE
    const result = await runProcess({
      program: 'git',
      args: ['rev-parse', '--git-dir', '--git-common-dir'],
      cwd,
      env: gitEnv,
      timeoutMs: 1500,
      maxOutputBytes: 65536
    })
    if (result.timedOut || result.outputTruncated) {
      return
    }
    if (result.code === 128 && result.stderr.includes('not a git repository')) {
      env.ORCA_CHECKOUT_KIND = 'non-git'
    } else if (result.code === 0) {
      const [dir, common, extra] = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
      if (dir && common && extra === undefined) {
        env.ORCA_CHECKOUT_KIND = resolve(cwd, dir) === resolve(cwd, common) ? 'primary' : 'worktree'
      }
    }
  } catch {
    // Missing Git or an inaccessible cwd leaves checkout identity unknown.
  }
}
