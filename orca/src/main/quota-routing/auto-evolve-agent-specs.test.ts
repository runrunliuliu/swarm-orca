import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  autoEvolveLaunchAgentArgs,
  hasAutoEvolveLaunchSpec,
  readAutoEvolveLaunchIdentity
} from './auto-evolve-agent-specs'

let dir: string | null = null

function fixture(): string {
  dir = mkdtempSync(join(tmpdir(), 'ae-specs-'))
  return dir
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true })
    dir = null
  }
})

describe('autoEvolveLaunchAgentArgs', () => {
  it('builds per-agent explicit launch args', () => {
    expect(autoEvolveLaunchAgentArgs('codex', { profile: 'p', modelId: 'm' })).toBe(
      '--dangerously-bypass-approvals-and-sandbox --profile p --model m'
    )
    expect(autoEvolveLaunchAgentArgs('devin', { profile: 'fam', modelId: 'var' })).toBe(
      '--permission-mode bypass --respect-workspace-trust false --model var'
    )
    expect(autoEvolveLaunchAgentArgs('pi', { profile: 'prov/mod', modelId: 'prov/mod' })).toBe(
      '--model prov/mod'
    )
    expect(autoEvolveLaunchAgentArgs('codebuddy', { profile: 'm', modelId: 'm' })).toBe(
      '--dangerously-skip-permissions --model custom-local:m'
    )
    expect(autoEvolveLaunchAgentArgs('antigravity', { profile: 'm', modelId: 'm' })).toBe(
      '--dangerously-skip-permissions --model m'
    )
    expect(
      autoEvolveLaunchAgentArgs('trae', {
        profile: 'DeepSeek-V4.1-Flash',
        modelId: 'DeepSeek-V4.1-Flash'
      })
    ).toBe('--yolo --model DeepSeek-V4.1-Flash')
  })

  it('pins the model without --profile only for the reserved default marker', () => {
    // A named profile keeps --profile even when its name equals its model:
    // its own config can differ from the bare default, and model-only
    // post-launch evidence could not detect the missing profile.
    expect(autoEvolveLaunchAgentArgs('codex', { profile: 'default', modelId: 'm' })).toBe(
      '--dangerously-bypass-approvals-and-sandbox --model m'
    )
    expect(autoEvolveLaunchAgentArgs('codex', { profile: 'm', modelId: 'm' })).toBe(
      '--dangerously-bypass-approvals-and-sandbox --profile m --model m'
    )
    expect(autoEvolveLaunchAgentArgs('pi', { profile: 'default', modelId: 'prov/m' })).toBe(
      '--model prov/m'
    )
  })

  it('returns null for agents without a launch spec', () => {
    expect(autoEvolveLaunchAgentArgs('claude', { profile: 'p', modelId: 'm' })).toBeNull()
    expect(autoEvolveLaunchAgentArgs('codex-ark', { profile: 'p', modelId: 'm' })).toBeNull()
    expect(autoEvolveLaunchAgentArgs('not-an-agent', { profile: 'p', modelId: 'm' })).toBeNull()
    expect(hasAutoEvolveLaunchSpec('claude')).toBe(false)
    expect(hasAutoEvolveLaunchSpec('antigravity')).toBe(true)
    expect(hasAutoEvolveLaunchSpec('devin')).toBe(true)
    expect(hasAutoEvolveLaunchSpec('trae')).toBe(true)
  })
})

describe('readAutoEvolveLaunchIdentity devin', () => {
  function devinFixture(root: string): string {
    const configDir = join(root, 'devin')
    writeJson(join(configDir, 'config.json'), {
      agent: {
        model: 'swe-2-flash-medium',
        preferred_family_models: {
          'swe-2-flash': 'swe-2-flash-medium',
          'gemini-4-neon': 'gemini-4-neon-medium'
        }
      }
    })
    writeJson(join(configDir, 'models.json'), {
      models: [{ id: 'swe-2-flash' }, { id: 'gemini-4-neon' }]
    })
    return configDir
  }

  it('resolves the default variant UID back to its family profile', () => {
    const root = fixture()
    const configDir = devinFixture(root)
    expect(readAutoEvolveLaunchIdentity('devin', undefined, { devinConfigDir: configDir })).toEqual(
      {
        profile: 'swe-2-flash',
        modelId: 'swe-2-flash-medium'
      }
    )
  })

  it('resolves a named family profile to its preferred variant', () => {
    const root = fixture()
    const configDir = devinFixture(root)
    expect(
      readAutoEvolveLaunchIdentity('devin', 'gemini-4-neon', { devinConfigDir: configDir })
    ).toEqual({ profile: 'gemini-4-neon', modelId: 'gemini-4-neon-medium' })
  })

  it('fails closed on unknown profiles, missing maps and ambiguous variants', () => {
    const root = fixture()
    const configDir = devinFixture(root)
    expect(
      readAutoEvolveLaunchIdentity('devin', 'not-a-model', { devinConfigDir: configDir })
    ).toBeNull()
    expect(
      readAutoEvolveLaunchIdentity('devin', 'swe-2-flash', {
        devinConfigDir: join(root, 'missing')
      })
    ).toBeNull()
    // A variant claimed by two families cannot be attributed uniquely.
    writeJson(join(configDir, 'config.json'), {
      agent: {
        model: 'shared-variant',
        preferred_family_models: { famA: 'shared-variant', famB: 'shared-variant' }
      }
    })
    writeJson(join(configDir, 'models.json'), { models: [{ id: 'famA' }, { id: 'famB' }] })
    expect(
      readAutoEvolveLaunchIdentity('devin', undefined, { devinConfigDir: configDir })
    ).toBeNull()
  })
})

describe('readAutoEvolveLaunchIdentity pi', () => {
  function piFixture(root: string): string {
    const agentDir = join(root, 'pi')
    writeJson(join(agentDir, 'models.json'), {
      providers: {
        rapidproxy: { models: [{ id: 'deepseek-v4.1-flash' }] }
      }
    })
    writeJson(join(agentDir, 'models-store.json'), {
      deepseek: { models: [{ id: 'deepseek-flash' }, { id: 'deepseek-reasoner' }] }
    })
    writeJson(join(agentDir, 'settings.json'), {
      defaultProvider: 'deepseek',
      defaultModel: 'deepseek-flash'
    })
    return agentDir
  }

  it('resolves the default provider/model selector from the builtin catalog', () => {
    const root = fixture()
    const agentDir = piFixture(root)
    expect(readAutoEvolveLaunchIdentity('pi', undefined, { piAgentDir: agentDir })).toEqual({
      profile: 'deepseek/deepseek-flash',
      modelId: 'deepseek/deepseek-flash'
    })
  })

  it('accepts custom-provider selectors and rejects unknown ones', () => {
    const root = fixture()
    const agentDir = piFixture(root)
    expect(
      readAutoEvolveLaunchIdentity('pi', 'rapidproxy/deepseek-v4.1-flash', {
        piAgentDir: agentDir
      })
    ).toEqual({
      profile: 'rapidproxy/deepseek-v4.1-flash',
      modelId: 'rapidproxy/deepseek-v4.1-flash'
    })
    expect(
      readAutoEvolveLaunchIdentity('pi', 'deepseek/not-a-model', { piAgentDir: agentDir })
    ).toBeNull()
    expect(
      readAutoEvolveLaunchIdentity('pi', 'unknown/deepseek-flash', { piAgentDir: agentDir })
    ).toBeNull()
  })
})

describe('readAutoEvolveLaunchIdentity codebuddy', () => {
  it('verifies models.json ids for explicit and default profiles', () => {
    const root = fixture()
    const dir = join(root, 'codebuddy')
    writeJson(join(dir, 'models.json'), { models: [{ id: 'deepseek-v4.1-flash' }] })
    writeJson(join(dir, 'settings.json'), { model: 'deepseek-v4.1-flash' })
    const roots = { codebuddyDir: dir }
    expect(readAutoEvolveLaunchIdentity('codebuddy', undefined, roots)).toEqual({
      profile: 'deepseek-v4.1-flash',
      modelId: 'deepseek-v4.1-flash'
    })
    expect(readAutoEvolveLaunchIdentity('codebuddy', 'deepseek-v4.1-flash', roots)).toEqual({
      profile: 'deepseek-v4.1-flash',
      modelId: 'deepseek-v4.1-flash'
    })
    expect(readAutoEvolveLaunchIdentity('codebuddy', 'other', roots)).toBeNull()
  })

  it('fails closed when the default model is not a configured custom model', () => {
    const root = fixture()
    const dir = join(root, 'codebuddy')
    writeJson(join(dir, 'models.json'), { models: [{ id: 'deepseek-v4.1-flash' }] })
    writeJson(join(dir, 'settings.json'), { model: 'default-model' })
    expect(readAutoEvolveLaunchIdentity('codebuddy', undefined, { codebuddyDir: dir })).toBeNull()
  })
})

describe('readAutoEvolveLaunchIdentity antigravity', () => {
  const catalog = {
    slugs: new Set(['gemini-4-neon-medium', 'gemini-4-neon-high', 'claude-opus-5-5-high']),
    labelToSlug: new Map([
      ['Gemini 4 Neon (Medium)', 'gemini-4-neon-medium'],
      ['Gemini 4 Neon (High)', 'gemini-4-neon-high'],
      ['Claude Opus 5.5 (High)', 'claude-opus-5-5-high']
    ])
  }

  function agyFixture(root: string, model: string): string {
    const dir = join(root, 'agy')
    writeJson(join(dir, 'settings.json'), { model })
    return dir
  }

  it('verifies a named profile only when it is a catalog slug', () => {
    const root = fixture()
    const dir = agyFixture(root, 'Gemini 4 Neon (Medium)')
    const roots = { antigravityDir: dir }
    expect(
      readAutoEvolveLaunchIdentity('antigravity', 'gemini-4-neon-high', roots, catalog)
    ).toEqual({ profile: 'gemini-4-neon-high', modelId: 'gemini-4-neon-high' })
    expect(readAutoEvolveLaunchIdentity('antigravity', 'not-a-slug', roots, catalog)).toBeNull()
    // A display label is not a launch slug.
    expect(
      readAutoEvolveLaunchIdentity('antigravity', 'Gemini 4 Neon (Medium)', roots, catalog)
    ).toBeNull()
  })

  it('resolves the default settings.json label through the unique label map', () => {
    const root = fixture()
    const dir = agyFixture(root, 'Gemini 4 Neon (Medium)')
    const roots = { antigravityDir: dir }
    expect(readAutoEvolveLaunchIdentity('antigravity', 'default', roots, catalog)).toEqual({
      profile: 'default',
      modelId: 'gemini-4-neon-medium'
    })
    expect(readAutoEvolveLaunchIdentity('antigravity', undefined, roots, catalog)).toEqual({
      profile: 'default',
      modelId: 'gemini-4-neon-medium'
    })
    // A settings value that is already a slug hits directly.
    writeJson(join(dir, 'settings.json'), { model: 'claude-opus-5-5-high' })
    expect(readAutoEvolveLaunchIdentity('antigravity', undefined, roots, catalog)).toEqual({
      profile: 'default',
      modelId: 'claude-opus-5-5-high'
    })
  })

  it('fails closed without a catalog, on unknown labels and on ambiguous ones', () => {
    const root = fixture()
    const dir = agyFixture(root, 'Gemini 4 Neon (Medium)')
    const roots = { antigravityDir: dir }
    // No warmed catalog: no independent evidence.
    expect(readAutoEvolveLaunchIdentity('antigravity', 'gemini-4-neon-medium', roots)).toBeNull()
    expect(readAutoEvolveLaunchIdentity('antigravity', 'default', roots, null)).toBeNull()
    // Label absent from the catalog.
    writeJson(join(dir, 'settings.json'), { model: 'Unknown Model (X)' })
    expect(readAutoEvolveLaunchIdentity('antigravity', 'default', roots, catalog)).toBeNull()
    // Ambiguous label: two slugs claim it, labelToSlug dropped the entry.
    const ambiguous = {
      slugs: new Set(['slug-a', 'slug-b']),
      labelToSlug: new Map<string, string>()
    }
    writeJson(join(dir, 'settings.json'), { model: 'Gemini 4 Neon (Medium)' })
    expect(readAutoEvolveLaunchIdentity('antigravity', 'default', roots, ambiguous)).toBeNull()
    // Missing settings file.
    rmSync(dir, { recursive: true, force: true })
    expect(readAutoEvolveLaunchIdentity('antigravity', 'default', roots, catalog)).toBeNull()
  })
})

describe('readAutoEvolveLaunchIdentity trae', () => {
  it('resolves supported visible slugs from models_cache.json and default from traecli.toml', () => {
    const root = fixture()
    const traeHome = join(root, 'trae')
    writeJson(join(traeHome, 'cli', 'models_cache.json'), {
      models: [
        { slug: 'DeepSeek-V4.1-Flash', supported_in_api: true, visibility: 'list' },
        { slug: 'Seed-2.2-Turbo', supported_in_api: true, visibility: 'list' },
        { slug: 'Hidden-Model', supported_in_api: true, visibility: 'hidden' },
        { slug: 'Unsupported-Model', supported_in_api: false, visibility: 'list' }
      ]
    })
    writeFileSync(
      join(traeHome, 'traecli.toml'),
      'model = "DeepSeek-V4.1-Flash"\n[projects."/tmp"]\nmodel = "Seed-2.2-Turbo"\n'
    )
    const roots = { traeHome }
    expect(readAutoEvolveLaunchIdentity('trae', undefined, roots)).toEqual({
      profile: 'DeepSeek-V4.1-Flash',
      modelId: 'DeepSeek-V4.1-Flash'
    })
    expect(readAutoEvolveLaunchIdentity('trae', 'Seed-2.2-Turbo', roots)).toEqual({
      profile: 'Seed-2.2-Turbo',
      modelId: 'Seed-2.2-Turbo'
    })
    expect(readAutoEvolveLaunchIdentity('trae', 'Hidden-Model', roots)).toBeNull()
    expect(readAutoEvolveLaunchIdentity('trae', 'Unsupported-Model', roots)).toBeNull()
    expect(readAutoEvolveLaunchIdentity('trae', 'Unknown-Model', roots)).toBeNull()
  })

  it('fails closed when models_cache.json is missing or traecli.toml has no top-level model', () => {
    const root = fixture()
    const traeHome = join(root, 'trae-empty')
    mkdirSync(traeHome, { recursive: true })
    expect(readAutoEvolveLaunchIdentity('trae', 'DeepSeek-V4.1-Flash', { traeHome })).toBeNull()
    writeJson(join(traeHome, 'cli', 'models_cache.json'), {
      models: [{ slug: 'DeepSeek-V4.1-Flash', supported_in_api: true, visibility: 'list' }]
    })
    writeFileSync(join(traeHome, 'traecli.toml'), '[projects."/tmp"]\nmodel = "DeepSeek-V4.1-Flash"\n')
    expect(readAutoEvolveLaunchIdentity('trae', undefined, { traeHome })).toBeNull()
  })
})

describe('readAutoEvolveLaunchIdentity unsupported agents', () => {
  it('returns null for antigravity without a catalog and unknown agents', () => {
    expect(readAutoEvolveLaunchIdentity('antigravity', 'default')).toBeNull()
    expect(readAutoEvolveLaunchIdentity('not-an-agent', 'x')).toBeNull()
  })
})
