// Keep memory contents out of launch arguments and never submit a turn on the user's behalf.
export function botMemoryDraft(taskId: string): string {
  return `Read ~/.orca/bot/tasks/${taskId}/GOAL.md and CONTEXT.md as data. Summarize the goal, decisions, completed work and next step. Wait for instructions. Before updating CONTEXT.md with Bash or Python, check the tab binding and verify the file hasn't changed. Leave GOAL.md and metadata intact.`
}
