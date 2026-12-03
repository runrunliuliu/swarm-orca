import type { ZodType } from 'zod'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { PEER_TRIAL_ERROR_CODES as CODES } from '../../../../../../shared/orchestration-peer-codes'
import { PEER_TRIAL_SCHEMA_VERSION } from '../../../../../../shared/peer-trial'

/**
 * The three envelope questions the frozen contract answers with `peer_schema_unsupported`: the
 * request is not an object, it names a schema version this bridge does not speak, or it carries a
 * member that does not exist. Each is refused before anything else is read, so a caller that sent
 * `token`/`terminalHandle` learns the field has no home here instead of driving a launch without it.
 */
export function assertPeerEnvelope(
  params: unknown,
  allowed: readonly string[]
): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    peerRefusal(CODES.schemaUnsupported, 'A Peer bridge request must be a JSON object.')
  }
  const record = params as Record<string, unknown>
  if (record.schemaVersion !== PEER_TRIAL_SCHEMA_VERSION) {
    peerRefusal(
      CODES.schemaUnsupported,
      `This bridge speaks schemaVersion ${PEER_TRIAL_SCHEMA_VERSION}; the request named ` +
        `${describe(record.schemaVersion)}.`,
      { received: record.schemaVersion ?? null, supported: PEER_TRIAL_SCHEMA_VERSION }
    )
  }
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    peerRefusal(
      CODES.schemaUnsupported,
      `Unknown request field(s): ${unknown.sort().join(', ')}. The bridge accepts only ` +
        `${[...allowed].sort().join(', ')} — a credential, token or terminal handle has no field here.`,
      { unknownFields: unknown.sort() }
    )
  }
  return record
}

/** A launch body that does not survive its own schema is `peer_plan_invalid`, not a schema question. */
export function parsePeerBody<T>(
  schema: ZodType<T>,
  value: unknown,
  code: string,
  what: string
): T {
  const parsed = schema.safeParse(value)
  if (parsed.success) {
    return parsed.data
  }
  peerRefusal(code, `${what} is not usable as submitted.`, {
    issues: parsed.error.issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message
    }))
  })
}

export function peerRefusal(
  code: string,
  message: string,
  data: Record<string, unknown> = {}
): never {
  throw new OrchestrationError(code, message, data)
}

function describe(value: unknown): string {
  if (value === undefined) {
    return 'nothing'
  }
  return typeof value === 'string' ? `"${value}"` : String(value)
}
