import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveAbsoluteDirOverride } from '../../shared/absolute-dir-override'

/**
 * Devin CLI's local data root, mirroring `session-scanner-agent-sources.ts`:
 * `%APPDATA%\devin\cli` on Windows, `$XDG_DATA_HOME/devin/cli` (default
 * `~/.local/share/devin/cli`) elsewhere, with `DEVIN_HOME` as the override.
 * Transcripts live in `<root>/transcripts` and, since CLI 3000.10.31, ATIF
 * exports in `<root>/agent_logs`; `sessions.db` sits at the root and indexes
 * both.
 */
export function resolveDevinCliRoot(override?: string): string {
  return resolveAbsoluteDirOverride(
    override ?? process.env.DEVIN_HOME,
    process.platform === 'win32'
      ? join(process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming'), 'devin', 'cli')
      : join(
          process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share'),
          'devin',
          'cli'
        )
  )
}

export type DevinUsageRoots = {
  transcriptDirs: string[]
  sessionsDbPath: string
}

export function resolveDevinUsageRoots(cliRoot = resolveDevinCliRoot()): DevinUsageRoots {
  return {
    transcriptDirs: [join(cliRoot, 'transcripts'), join(cliRoot, 'agent_logs')],
    sessionsDbPath: join(cliRoot, 'sessions.db')
  }
}
