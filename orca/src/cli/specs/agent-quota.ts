import { GLOBAL_FLAGS, type CommandSpec } from '../args'

export const AGENT_QUOTA_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['agent', 'recommend'],
    summary:
      'Recommend the best agent candidate for a task tier from live quota pool state (advisory)',
    usage: 'orca agent recommend [--task-tier light|standard|heavy] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'task-tier'],
    examples: [
      'orca agent recommend',
      'orca agent recommend --task-tier heavy',
      'orca agent recommend --task-tier light --json'
    ],
    notes: [
      'Read-only advisory ranking; it never launches an agent or changes a manual selection.',
      'Pool state comes from the runtime on the selected host; --environment / --pairing-code pick a paired server.'
    ]
  }
]
