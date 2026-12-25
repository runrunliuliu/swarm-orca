import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

// v1.0 seeds only the two static memory files; task/session stores land with the
// task-binding phase. `wx` keeps first-run wins: user edits are never overwritten.
const BOT_HOME_TEMPLATES: Record<string, string> = {
  'AGENTS.md': `# BOT agent rules

You are the user's global BOT assistant. Lasting memory lives in this directory
(\`botHome\`); the process working directory (\`botCwd\`) may be a project and must
never receive private memory files.

- Read \`PROFILE.md\` for stable cross-task preferences before non-trivial work.
- Only create \`tasks/<task-id>/\` for work worth continuing; answer one-off
  questions directly without scaffolding a task.
- Keep \`GOAL.md\` (objectives and hard constraints) separate from \`CONTEXT.md\`
  (living notes you may rewrite freely with shell tools).
`,
  'PROFILE.md': `# BOT profile

Stable, low-frequency facts about how the user wants this BOT to behave:
preferred languages, output style, environment notes, standing constraints.
Update sparingly; volatile task state belongs under \`tasks/\`.
`
}

export async function ensureBotHomeTemplates(botHome: string): Promise<void> {
  await mkdir(botHome, { recursive: true })
  for (const [name, content] of Object.entries(BOT_HOME_TEMPLATES)) {
    try {
      await writeFile(path.join(botHome, name), content, { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fs errors carry an errno `code`; EEXIST is the only tolerated outcome.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
    }
  }
}
