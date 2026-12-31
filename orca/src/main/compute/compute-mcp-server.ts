import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { ComputeServiceError, type ComputeService } from './compute-service'
import { COMPUTE_MCP_TOOLS, JOB_TOOL_OPS, type McpTool } from './compute-mcp-tools'
import type { ComputeActionParams } from '../../shared/compute-types'

type JsonObject = Record<string, unknown>

export { COMPUTE_MCP_TOOLS }

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toolResult(data: unknown): JsonObject {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
  }
}

function toolError(detail: unknown): JsonObject {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }]
  }
}

function matchesJsonType(schema: unknown, value: unknown): boolean {
  if (!isRecord(schema) || typeof schema.type !== 'string') {
    return true
  }
  switch (schema.type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return (
        Array.isArray(value) &&
        (!isRecord(schema.items) || value.every((item) => matchesJsonType(schema.items, item)))
      )
    case 'object':
      return isRecord(value)
    default:
      return true
  }
}

/** First inputSchema.properties type violation, or null when args are well-formed. */
function toolArgumentTypeError(tool: McpTool, args: JsonObject): string | null {
  const properties = isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {}
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) {
      continue
    }
    const prop = properties[key]
    if (prop !== undefined && !matchesJsonType(prop, value)) {
      const expected = isRecord(prop) && typeof prop.type === 'string' ? prop.type : 'unknown'
      return `invalid argument '${key}' for ${tool.name}: expected ${expected}`
    }
  }
  return null
}

async function callTool(
  service: ComputeService,
  name: string,
  args: JsonObject
): Promise<JsonObject> {
  const params = args as ComputeActionParams
  try {
    if (name in JOB_TOOL_OPS) {
      return toolResult(await service.job({ ...params, op: JOB_TOOL_OPS[name] }))
    }
    switch (name) {
      case 'compute_doctor':
        return toolResult(await service.doctor(params))
      case 'compute_up':
        return toolResult(await service.up(params))
      case 'compute_list':
        return toolResult(await service.list(params))
      case 'compute_sync':
        return toolResult(await service.sync(params))
      case 'compute_run':
        return toolResult(await service.run(params))
      case 'compute_pull':
        return toolResult(await service.pull(params))
      case 'compute_down':
        return toolResult(await service.down(params))
      case 'compute_quota':
        return toolResult(await service.quota(params))
      default:
        return toolError({ code: 'ACTION_NOT_SUPPORTED', message: `unknown tool '${name}'` })
    }
  } catch (error) {
    if (error instanceof ComputeServiceError) {
      return toolError(error.detail)
    }
    return toolError({
      code: 'INTERNAL',
      message: error instanceof Error ? error.message : String(error)
    })
  }
}

export type ComputeMcpServerInfo = {
  name: string
  version: string
}

/**
 * Handle one JSON-RPC message. Returns the response object, or `null` for
 * notifications (requests without an `id` never get a reply on stdio MCP).
 */
export async function handleComputeMcpMessage(
  service: ComputeService,
  message: unknown,
  serverInfo: ComputeMcpServerInfo = { name: 'orca-compute', version: '0.0.0' }
): Promise<JsonObject | null> {
  if (!isRecord(message) || message.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: isRecord(message) && 'id' in message ? message.id : null,
      error: { code: -32600, message: 'invalid JSON-RPC request' }
    }
  }
  const id = message.id
  const isNotification = id === undefined || id === null
  const method = message.method
  if (typeof method !== 'string') {
    return isNotification
      ? null
      : { jsonrpc: '2.0', id, error: { code: -32600, message: 'missing method' } }
  }

  const reply = (result: unknown): JsonObject | null =>
    isNotification ? null : { jsonrpc: '2.0', id, result }
  const fail = (code: number, text: string): JsonObject | null =>
    isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: text } }

  switch (method) {
    case 'initialize': {
      const params = isRecord(message.params) ? message.params : {}
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : null
      return reply({
        protocolVersion: requested ?? '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo
      })
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({ tools: COMPUTE_MCP_TOOLS })
    case 'tools/call': {
      const params = isRecord(message.params) ? message.params : {}
      const name = params.name
      const tool = COMPUTE_MCP_TOOLS.find((candidate) => candidate.name === name)
      if (typeof name !== 'string' || !tool) {
        return fail(-32602, `unknown tool: ${String(name)}`)
      }
      // A tools/call without an id is a notification: it must never run a
      // side-effecting tool, and it gets no response either way.
      if (isNotification) {
        return null
      }
      if (params.arguments !== undefined && !isRecord(params.arguments)) {
        return fail(-32602, `arguments for ${name} must be an object`)
      }
      const args = isRecord(params.arguments) ? params.arguments : {}
      const required = Array.isArray(tool.inputSchema.required)
        ? (tool.inputSchema.required as unknown[]).filter(
            (item): item is string => typeof item === 'string'
          )
        : []
      const missing = required.filter((key) => args[key] === undefined || args[key] === null)
      if (missing.length > 0) {
        return fail(-32602, `missing required argument(s) for ${name}: ${missing.join(', ')}`)
      }
      const typeError = toolArgumentTypeError(tool, args)
      if (typeError) {
        return fail(-32602, typeError)
      }
      return reply(await callTool(service, name, args))
    }
    case 'resources/list':
    case 'prompts/list':
      return reply({ [method === 'resources/list' ? 'resources' : 'prompts']: [] })
    default:
      return fail(-32601, `method not found: ${method}`)
  }
}

/**
 * Serve MCP over newline-delimited JSON-RPC on stdio. Resolves when `input`
 * ends; a malformed line produces a parse-error response, never a crash.
 */
export async function serveComputeMcpStdio(
  service: ComputeService,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  serverInfo?: ComputeMcpServerInfo
): Promise<void> {
  const lines = createInterface({ input, terminal: false })
  const pending: Promise<void>[] = []
  for await (const line of lines) {
    if (!line.trim()) {
      continue
    }
    pending.push(
      (async () => {
        let message: unknown
        try {
          message = JSON.parse(line)
        } catch {
          output.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'parse error' }
            })}\n`
          )
          return
        }
        const response = await handleComputeMcpMessage(service, message, serverInfo)
        if (response) {
          output.write(`${JSON.stringify(response)}\n`)
        }
      })()
    )
  }
  await Promise.all(pending)
}
