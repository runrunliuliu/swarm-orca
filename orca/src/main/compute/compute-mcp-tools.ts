type JsonObject = Record<string, unknown>

export type McpTool = {
  name: string
  description: string
  inputSchema: JsonObject
}

const SESSION_ID_PROPERTY = {
  description: 'Unified session id `<provider>:<providerSessionId>` or a bare provider session id',
  type: 'string'
}
const PROVIDER_PROPERTY = {
  description: 'Provider id (e.g. "colab"); optional when exactly one provider is installed',
  type: 'string'
}

function objectSchema(
  properties: Record<string, JsonObject>,
  required: string[] = []
): JsonObject {
  return {
    type: 'object',
    properties,
    required,
    additionalProperties: true
  }
}

export const COMPUTE_MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'compute_doctor',
    description: 'Check provider readiness: install state, auth status and upstream prerequisites',
    inputSchema: objectSchema({ provider: PROVIDER_PROPERTY })
  },
  {
    name: 'compute_up',
    description: 'Allocate a remote compute session on a provider',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        tier: { description: 'Accelerator tier, e.g. "T4"', type: 'string' },
        name: { description: 'Optional session name hint', type: 'string' },
        workdir: { description: 'Optional remote working directory', type: 'string' },
        owner: {
          description: 'Optional ownership context {worktreeId, runId, taskId, hostId}',
          type: 'object'
        },
        providerOptions: {
          description: 'Provider-specific options passed through untouched',
          type: 'object'
        }
      },
      ['tier']
    )
  },
  {
    name: 'compute_list',
    description: 'List compute sessions known to a provider, merged with local ownership',
    inputSchema: objectSchema({ provider: PROVIDER_PROPERTY })
  },
  {
    name: 'compute_sync',
    description: 'Sync a local directory to the remote session',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        providerSessionId: SESSION_ID_PROPERTY,
        localPath: { type: 'string' },
        remotePath: { type: 'string' },
        excludes: { type: 'array', items: { type: 'string' } }
      },
      ['providerSessionId', 'localPath']
    )
  },
  {
    name: 'compute_run',
    description: 'Run a one-shot command on a remote session and return its output',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        providerSessionId: SESSION_ID_PROPERTY,
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutSec: { type: 'number' }
      },
      ['providerSessionId', 'command']
    )
  },
  {
    name: 'compute_job_submit',
    description: 'Submit a long-running job on a remote session',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        providerSessionId: SESSION_ID_PROPERTY,
        command: { type: 'string' }
      },
      ['providerSessionId', 'command']
    )
  },
  {
    name: 'compute_job_list',
    description: 'List jobs on a remote session',
    inputSchema: objectSchema(
      { provider: PROVIDER_PROPERTY, providerSessionId: SESSION_ID_PROPERTY },
      ['providerSessionId']
    )
  },
  {
    name: 'compute_job_logs',
    description: 'Fetch logs for a job on a remote session',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        providerSessionId: SESSION_ID_PROPERTY,
        jobId: { type: 'string' }
      },
      ['providerSessionId', 'jobId']
    )
  },
  {
    name: 'compute_job_wait',
    description: 'Wait for a job on a remote session to reach a terminal state',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        providerSessionId: SESSION_ID_PROPERTY,
        jobId: { type: 'string' },
        timeoutSec: { type: 'number' }
      },
      ['providerSessionId', 'jobId']
    )
  },
  {
    name: 'compute_job_stop',
    description: 'Stop a running job on a remote session',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        providerSessionId: SESSION_ID_PROPERTY,
        jobId: { type: 'string' }
      },
      ['providerSessionId', 'jobId']
    )
  },
  {
    name: 'compute_pull',
    description: 'Pull files from a remote session to a local path',
    inputSchema: objectSchema(
      {
        provider: PROVIDER_PROPERTY,
        providerSessionId: SESSION_ID_PROPERTY,
        remotePath: { type: 'string' },
        localPath: { type: 'string' }
      },
      ['providerSessionId', 'remotePath', 'localPath']
    )
  },
  {
    name: 'compute_down',
    description: 'Release a remote compute session',
    inputSchema: objectSchema(
      { provider: PROVIDER_PROPERTY, providerSessionId: SESSION_ID_PROPERTY },
      ['providerSessionId']
    )
  },
  {
    name: 'compute_quota',
    description: 'Report provider quota/credits remaining',
    inputSchema: objectSchema({ provider: PROVIDER_PROPERTY })
  }
]

export const JOB_TOOL_OPS: Record<string, string> = {
  compute_job_submit: 'submit',
  compute_job_list: 'list',
  compute_job_logs: 'logs',
  compute_job_wait: 'wait',
  compute_job_stop: 'stop'
}
