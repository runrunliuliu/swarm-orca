import { describe, expect, it } from 'vitest'
import {
  evaluateTraeCliVersionSupport,
  extractTraeBannerVersion,
  isSupportedTraeHookCliVersion,
  parseTraeCliVersion,
  resolveTraeExecutableFromCommand,
  SUPPORTED_TRAE_HOOK_CLI_VERSIONS
} from './trae-cli-version'

describe('trae-cli-version', () => {
  it('parses CLI and banner version strings', () => {
    expect(parseTraeCliVersion('traecli 0.212.1\n')).toBe('0.212.1')
    expect(parseTraeCliVersion('TRAE CLI (v0.219.0)')).toBe('0.219.0')
    expect(parseTraeCliVersion('not a version')).toBeNull()
    expect(extractTraeBannerVersion('│ █ ◆ ◆ █  TRAE CLI (v0.209.1) │')).toBe('0.209.1')
    expect(extractTraeBannerVersion('  TRAE CLI (v0.219.0)\n  ? for shortcuts')).toBe('0.219.0')
    expect(extractTraeBannerVersion('model: gpt-5.5 (v0.219.0)')).toBeNull()
  })

  it('accepts the documented supported window and warns on unsupported releases like 0.219.0', () => {
    for (const version of SUPPORTED_TRAE_HOOK_CLI_VERSIONS) {
      expect(isSupportedTraeHookCliVersion(version)).toBe(true)
      expect(evaluateTraeCliVersionSupport(version)).toEqual({ supported: true, version })
    }

    expect(isSupportedTraeHookCliVersion('0.219.0')).toBe(false)
    const unsupported = evaluateTraeCliVersionSupport('0.219.0')
    expect(unsupported.supported).toBe(false)
    if (unsupported.supported === false) {
      expect(unsupported.version).toBe('0.219.0')
      expect(unsupported.warning).toContain('0.219.0')
      expect(unsupported.warning).toContain('0.209.1')
    }

    expect(evaluateTraeCliVersionSupport(null)).toEqual({ supported: null, version: null })
  })

  it('resolves the Trae executable from optional command overrides', () => {
    expect(resolveTraeExecutableFromCommand(undefined)).toBe('traecli')
    expect(resolveTraeExecutableFromCommand('/opt/trae/bin/traecli --no-daemon')).toBe(
      '/opt/trae/bin/traecli'
    )
    expect(resolveTraeExecutableFromCommand('"/opt/My Trae/traecli" --yolo')).toBe(
      '/opt/My Trae/traecli'
    )
  })
})
