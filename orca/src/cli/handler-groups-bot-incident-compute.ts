import type { HandlerGroup } from './handler-group-manifest'

export const BOT_INCIDENT_COMPUTE_GROUPS: readonly HandlerGroup[] = [
  {
    name: 'bot',
    keys: [
      'bot task status',
      'bot task create',
      'bot task bind',
      'bot task list',
      'bot memory show',
      'bot task dispatch',
      'bot task link',
      'bot tab create'
    ],
    load: async () => (await import('./handlers/bot.js')).BOT_HANDLERS
  },
  {
    name: 'incident',
    keys: [
      'incident list',
      'incident show',
      'incident decide',
      'incident report',
      'incident wait',
      'incident pane-clocks',
      'incident tool-failures',
      'incident export',
      // M7 merge seam: C exported `mirrorIncident` in INCIDENT_HANDLERS but the eager routing table
      // never listed it, so the one command that reads the mirror's link state was unreachable.
      'incident mirror',
      'incident archive',
      'incident acceptance declare',
      'incident acceptance list',
      'incident acceptance show',
      'incident acceptance resolve',
      'incident prune'
    ],
    load: async () => (await import('./handlers/incident.js')).INCIDENT_HANDLERS
  },
  {
    name: 'compute',
    keys: [
      'compute mcp',
      'compute provider',
      'compute doctor',
      'compute auth',
      'compute up',
      'compute list',
      'compute down',
      'compute sync',
      'compute run',
      'compute job',
      'compute pull',
      'compute quota'
    ],
    load: async () => (await import('./handlers/compute.js')).COMPUTE_HANDLERS
  }
]
