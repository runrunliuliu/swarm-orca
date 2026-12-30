import {
  createTomlLineScanState,
  getTomlTableHeader,
  isTomlStructuralLine,
  parseTomlSingleLineStringValue,
  updateTomlLineScanState
} from '../codex/config-toml-line-scan'
import { parseTomlKeyPath, parseTomlTableHeaderPath } from '../codex/config-toml-key-path'
import { escapeTomlBasicString } from '../codex/config-toml-syntax'
import {
  computeTraeHookTrustedHash,
  getTraeHookTrustKey,
  TRAE_HOOK_EVENTS,
  TRAE_MARKETPLACE_NAME,
  TRAE_PLUGIN_ID,
  type TraeHookEventSpec
} from './hook-settings'

type TomlTableSection = {
  segments: string[]
  isArray: boolean
  /** Start offset in the original string (beginning of the header line). */
  start: number
  /** End offset in the original string (start of next header line or EOF). */
  end: number
  /** Start offset of the table body (immediately after the header line). */
  bodyStart: number
  /** Body text after the header line up to `end`. */
  body: string
}

function scanTomlTableSections(content: string): TomlTableSection[] {
  const sections: TomlTableSection[] = []
  let state = createTomlLineScanState()
  let offset = 0
  while (offset < content.length) {
    const lineStart = offset
    const nl = content.indexOf('\n', offset)
    const lineEnd = nl === -1 ? content.length : nl
    const nextOffset = nl === -1 ? content.length : nl + 1
    const line = content.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (isTomlStructuralLine(state)) {
      const header = getTomlTableHeader(line)
      if (header) {
        if (sections.length > 0) {
          const prev = sections[sections.length - 1]!
          prev.end = lineStart
          prev.body = content.slice(prev.bodyStart, lineStart)
        }
        const parsed = parseTomlTableHeaderPath(header)
        sections.push({
          segments: parsed?.segments ?? [],
          isArray: parsed?.isArray ?? false,
          start: lineStart,
          end: content.length,
          bodyStart: nextOffset,
          body: ''
        })
      }
    }
    state = updateTomlLineScanState(state, line)
    offset = nextOffset
  }
  if (sections.length > 0) {
    const last = sections[sections.length - 1]!
    last.end = content.length
    last.body = content.slice(last.bodyStart, content.length)
  }
  return sections
}

function stripLeadingBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
}

function readTableFields(body: string): Map<string, string> {
  const fields = new Map<string, string>()
  let state = createTomlLineScanState()
  let cursor = 0
  while (cursor < body.length) {
    const nl = body.indexOf('\n', cursor)
    const lineEnd = nl === -1 ? body.length : nl
    const line = body.slice(cursor, lineEnd).replace(/\r$/, '')
    if (isTomlStructuralLine(state)) {
      const parsed = parseTomlKeyPath(line)
      const name = parsed?.segments.length === 1 ? parsed.segments[0] : null
      if (parsed && name && line[parsed.end] === '=') {
        const raw = stripTrailingComment(line.slice(parsed.end + 1).trim())
        if (!fields.has(name)) {
          fields.set(name, raw)
        }
      }
    }
    state = updateTomlLineScanState(state, line)
    cursor = nl === -1 ? body.length : nl + 1
  }
  return fields
}

function stripTrailingComment(raw: string): string {
  let index = 0
  while (index < raw.length) {
    const char = raw[index]
    if (char === '#') {
      return raw.slice(0, index).trim()
    }
    if (char === '"' || char === "'") {
      const quoted = parseTomlSingleLineStringValue(raw, index)
      if (!quoted) {
        return raw.trim()
      }
      index = quoted.end
      continue
    }
    index += 1
  }
  return raw.trim()
}

function parseStringField(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null
  }
  const parsed = parseTomlSingleLineStringValue(raw, 0)
  return parsed && parsed.end === raw.length ? parsed.value : null
}

function parseBooleanField(raw: string | undefined): boolean | null {
  if (raw === 'true') {
    return true
  }
  if (raw === 'false') {
    return false
  }
  return null
}

function isManagedMarketplaceSection(section: TomlTableSection): boolean {
  return (
    !section.isArray &&
    section.segments.length === 2 &&
    section.segments[0] === 'marketplaces' &&
    section.segments[1] === TRAE_MARKETPLACE_NAME
  )
}

function isManagedPluginSection(section: TomlTableSection): boolean {
  return (
    !section.isArray &&
    section.segments.length === 2 &&
    section.segments[0] === 'plugins' &&
    section.segments[1] === TRAE_PLUGIN_ID
  )
}

function getManagedHookStateEventLabel(
  section: TomlTableSection
): TraeHookEventSpec['eventLabel'] | null {
  if (
    section.isArray ||
    section.segments.length !== 3 ||
    section.segments[0] !== 'hooks' ||
    section.segments[1] !== 'state'
  ) {
    return null
  }
  const key = section.segments[2]
  for (const event of TRAE_HOOK_EVENTS) {
    if (key === getTraeHookTrustKey(event.eventLabel)) {
      return event.eventLabel
    }
  }
  return null
}

function isManagedTraeSection(section: TomlTableSection): boolean {
  return (
    isManagedMarketplaceSection(section) ||
    isManagedPluginSection(section) ||
    getManagedHookStateEventLabel(section) !== null
  )
}

function removeSections(content: string, predicate: (section: TomlTableSection) => boolean): string {
  const sections = scanTomlTableSections(content)
  const toRemove = sections.filter(predicate)
  if (toRemove.length === 0) {
    return content
  }
  let cursor = 0
  let result = ''
  for (const section of toRemove) {
    result += content.slice(cursor, section.start)
    cursor = section.end
  }
  result += content.slice(cursor)
  // Blank lines can be significant inside user-owned multiline strings.
  return result
}

function buildManagedMarketplaceBlock(marketplaceDir: string): string {
  return [
    `[marketplaces.${TRAE_MARKETPLACE_NAME}]`,
    'source_type = "local"',
    `source = "${escapeTomlBasicString(marketplaceDir)}"`
  ].join('\n')
}

function buildManagedPluginBlock(): string {
  return [`[plugins."${escapeTomlBasicString(TRAE_PLUGIN_ID)}"]`, 'enabled = true'].join('\n')
}

function buildManagedHookTrustBlock(
  eventLabel: TraeHookEventSpec['eventLabel'],
  command: string
): string {
  const key = getTraeHookTrustKey(eventLabel)
  const hash = computeTraeHookTrustedHash(eventLabel, command)
  return [
    `[hooks.state."${escapeTomlBasicString(key)}"]`,
    'enabled = true',
    `trusted_hash = "${escapeTomlBasicString(hash)}"`
  ].join('\n')
}

/**
 * Upserts Orca's managed marketplace, plugin enablement, and hook trust entries
 * into `traecli.toml`, preserving all unrelated tables, keys, and comments.
 */
export function upsertTraeManagedTomlConfig(
  existingContent: string,
  marketplaceDir: string,
  command: string
): string {
  const stripped = stripLeadingBom(existingContent)
  const base = removeSections(stripped, isManagedTraeSection).trimEnd()
  const managedBlocks = [
    buildManagedMarketplaceBlock(marketplaceDir),
    buildManagedPluginBlock(),
    ...TRAE_HOOK_EVENTS.map((event) => buildManagedHookTrustBlock(event.eventLabel, command))
  ].join('\n\n')

  if (base.length === 0) {
    return `${managedBlocks}\n`
  }
  return `${base}\n\n${managedBlocks}\n`
}

/**
 * Removes Orca's managed marketplace, plugin enablement, and hook trust entries
 * from `traecli.toml`, preserving all user-owned configuration verbatim.
 */
export function removeTraeManagedTomlConfig(existingContent: string): {
  content: string
  changed: boolean
} {
  const stripped = stripLeadingBom(existingContent)
  const next = removeSections(stripped, isManagedTraeSection)
  if (next === stripped) {
    return { content: existingContent, changed: false }
  }
  const normalized = next.trim().length === 0 ? '' : `${next.trimEnd()}\n`
  return { content: normalized, changed: normalized !== existingContent }
}

export type TraeManagedTomlState = {
  marketplacePresent: boolean
  marketplaceValid: boolean
  pluginPresent: boolean
  pluginEnabled: boolean
  trustedEventLabels: Set<TraeHookEventSpec['eventLabel']>
  anyManagedEntryPresent: boolean
}

export function readTraeManagedTomlState(
  content: string,
  expectedMarketplaceDir: string,
  expectedCommand: string
): TraeManagedTomlState {
  const sections = scanTomlTableSections(stripLeadingBom(content))
  let marketplacePresent = false
  let marketplaceValid = false
  let pluginPresent = false
  let pluginEnabled = false
  const trustedEventLabels = new Set<TraeHookEventSpec['eventLabel']>()
  let anyManagedHookStatePresent = false

  for (const section of sections) {
    if (isManagedMarketplaceSection(section)) {
      marketplacePresent = true
      const fields = readTableFields(section.body)
      const sourceType = parseStringField(fields.get('source_type'))
      const source = parseStringField(fields.get('source'))
      if (sourceType === 'local' && source === expectedMarketplaceDir) {
        marketplaceValid = true
      }
      continue
    }
    if (isManagedPluginSection(section)) {
      pluginPresent = true
      const fields = readTableFields(section.body)
      if (parseBooleanField(fields.get('enabled')) === true) {
        pluginEnabled = true
      }
      continue
    }
    const eventLabel = getManagedHookStateEventLabel(section)
    if (eventLabel) {
      anyManagedHookStatePresent = true
      const fields = readTableFields(section.body)
      const enabled = parseBooleanField(fields.get('enabled'))
      const trustedHash = parseStringField(fields.get('trusted_hash'))
      const expectedHash = computeTraeHookTrustedHash(eventLabel, expectedCommand)
      if (enabled !== false && trustedHash === expectedHash) {
        trustedEventLabels.add(eventLabel)
      }
    }
  }

  return {
    marketplacePresent,
    marketplaceValid,
    pluginPresent,
    pluginEnabled,
    trustedEventLabels,
    anyManagedEntryPresent: marketplacePresent || pluginPresent || anyManagedHookStatePresent
  }
}
