import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

export const COMPUTE_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['compute', 'mcp'],
    summary: 'Serve compute_* tools to MCP clients over stdio',
    usage: 'orca compute mcp',
    allowedFlags: [...GLOBAL_FLAGS],
    notes: [
      'Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout; point an MCP client stdio server at this command.',
      'Providers are discovered from ~/.orca/compute/providers/<id>/provider.json and ORCA_COMPUTE_PROVIDER_DIRS.'
    ],
    examples: ['orca compute mcp']
  }
]
