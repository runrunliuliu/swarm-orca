import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from './helpers/orca-app'
import { startScenarioEvidence } from './helpers/evidence-capture'
import {
  buildAutoEvolveCreateParams,
  SKILL_RPC_PATH,
  writeAutoEvolveCreateParams
} from './helpers/auto-evolve-fixture'
import {
  agentTail,
  cliPrefix,
  openWorkspace,
  visibleCommand,
  type CliReceipt
} from './helpers/worktree-create-cli'
import { shellQuote } from './helpers/shell-quote'
import { prepareWorktreeCreateHarness, seededBaseSha } from './helpers/worktree-create-harness'
import { execInTerminal, waitForTerminalOutput } from './helpers/terminal'
import type {
  RankedCandidate,
  RoutingDecisionSnapshot
} from '../../src/shared/agent-quota-routing-types'

/**
 * Issue #324 end-to-end: `agent.quota.recommend({mode:'auto'})` must verify EACH
 * candidate's own profile — not just the host default — and `worktree.create`
 * under `launchSource: 'auto_evolve'` must launch the selected non-Codex agent
 * with explicit model args.
 *
 * The isolated E2E HOME is seeded with the same config files the identity
 * readers consult (pi models-store/settings + a usage session, devin
 * config/models, codebuddy models/settings), so the gate verdicts are real:
 *   - pi:e2e-good verifies and, once the pi soft-budget pool reports usage,
 *     is the only eligible candidate → selected;
 *   - pi:e2e-bad names a model the provider catalog does not have →
 *     launch_path_unverified (per-candidate, not per-agent);
 *   - devin/codebuddy candidates verify their profiles but their pools hold on
 *     quota evidence (no usage data) — never launch_path_unverified;
 *   - antigravity has no verifiable launch spec → launch_path_unverified.
 *
 * The rpc.py --auto-refill run then proves the launch half. The verifiable-
 * launch contract forbids agentCmdOverrides, so the REAL `pi` binary is
 * spawned with the bound args. The bound model is deliberately
 * `deepseek/deepseek-v4-pro`, NOT the account's real default
 * (`deepseek/deepseek-flash`), so pi's own `model_change` session record and
 * its TUI status bar prove the launch args — not the default — chose the
 * model. pi's promptInjectionMode is 'argv', so the required startupPrompt
 * makes pi run one-shot and exit; post-launch turn/identity verification
 * needs the agent's own hook feed and credentials, which the isolated HOME
 * lacks, so rpc.py stops at launch_unconfirmed; that boundary is reported,
 * not faked.
 */

const ISSUE = 324

type SeededHome = { homeDir: string }

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

/** Mirrors ~/.pi/agent/{models-store,settings}.json + sessions/**.jsonl. */
function seedPiAgent(homeDir: string): void {
  writeJson(path.join(homeDir, '.pi', 'agent', 'models-store.json'), {
    deepseek: { models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }
  })
  writeJson(path.join(homeDir, '.pi', 'agent', 'settings.json'), {
    defaultProvider: 'deepseek',
    defaultModel: 'deepseek-flash'
  })
  const now = new Date()
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const sessionDir = path.join(homeDir, '.pi', 'agent', 'sessions', '--e2e-auto-evolve--')
  mkdirSync(sessionDir, { recursive: true })
  const iso = now.toISOString()
  const lines = [
    { type: 'session', version: 3, id: 'sess-e2e', timestamp: iso, cwd: '/tmp/e2e' },
    {
      type: 'model_change',
      id: 'mc-1',
      parentId: null,
      timestamp: iso,
      provider: 'deepseek',
      modelId: 'deepseek-flash'
    },
    {
      type: 'message',
      id: 'm-1',
      parentId: 'mc-1',
      timestamp: iso,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'e2e usage' }],
        provider: 'deepseek',
        model: 'deepseek-flash',
        usage: {
          input: 1000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          totalTokens: 1100,
          cost: {
            input: 0.001,
            output: 0.0001,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.0011,
            totalFromProvider: true
          }
        }
      }
    }
  ]
  writeFileSync(
    path.join(sessionDir, `${stamp}_sess-e2e.jsonl`),
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
  )
}

function seedDevinAgent(homeDir: string): void {
  writeJson(path.join(homeDir, '.config', 'devin', 'config.json'), {
    agent: {
      model: 'swe-2-flash',
      preferred_family_models: { swe: 'swe-2-flash', deep: 'gemini-4-neon' }
    }
  })
  writeJson(path.join(homeDir, '.config', 'devin', 'models.json'), {
    models: [{ id: 'swe' }, { id: 'deep' }]
  })
}

function seedCodebuddyAgent(homeDir: string): void {
  writeJson(path.join(homeDir, '.codebuddy', 'models.json'), {
    models: [{ id: 'cb-model-1' }]
  })
  writeJson(path.join(homeDir, '.codebuddy', 'settings.json'), { model: 'cb-model-1' })
}

function routingConfig(): unknown {
  const softAdmission = { softBudget: { maxUsedPercent: 90, inFlightTaskPercent: 5 } }
  const pool = (
    poolId: string,
    label: string,
    kind: 'rate_limit_only' | 'credits',
    extra: Record<string, unknown>
  ) => ({
    poolId,
    label,
    kind,
    costTier: 'subscription',
    maxConcurrency: 1,
    defaultCooldownSec: 60,
    ...extra
  })
  return {
    schemaVersion: 1,
    pools: [
      pool('pi_pool', 'Pi proxy', 'rate_limit_only', {
        softBudget: {
          window: 'daily',
          usageProvider: 'pi',
          providerFilter: 'deepseek',
          maxTokens: 100000
        },
        admission: softAdmission
      }),
      pool('devin_pool', 'Devin plan', 'rate_limit_only', {
        softBudget: {
          window: 'daily',
          usageProvider: 'devin',
          modelFilter: 'swe',
          maxTokens: 1000
        },
        admission: softAdmission
      }),
      pool('cb_pool', 'CodeBuddy', 'credits', {
        softBudget: {
          window: 'daily',
          usageProvider: 'codebuddy',
          modelFilter: 'cb',
          maxTokens: 1000
        },
        admission: softAdmission
      }),
      pool('ag_pool', 'Antigravity', 'rate_limit_only', {})
    ],
    candidates: [
      {
        candidateId: 'pi:e2e-good',
        agent: 'pi',
        profile: 'deepseek/deepseek-v4-pro',
        modelId: 'deepseek/deepseek-v4-pro',
        poolId: 'pi_pool',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: {}
      },
      {
        candidateId: 'pi:e2e-bad',
        agent: 'pi',
        profile: 'deepseek/model-missing',
        modelId: 'deepseek/model-missing',
        poolId: 'pi_pool',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: {}
      },
      {
        candidateId: 'devin:e2e',
        agent: 'devin',
        profile: 'swe',
        modelId: 'swe-2-flash',
        poolId: 'devin_pool',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: {}
      },
      {
        candidateId: 'codebuddy:e2e',
        agent: 'codebuddy',
        profile: 'cb-model-1',
        modelId: 'cb-model-1',
        poolId: 'cb_pool',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: {}
      },
      {
        candidateId: 'antigravity:e2e',
        agent: 'antigravity',
        profile: 'Gemini 4 Neon (Medium)',
        modelId: 'gemini-4-neon',
        poolId: 'ag_pool',
        enabled: true,
        allowedTaskTiers: ['light', 'standard', 'heavy'],
        taskAffinity: {}
      }
    ]
  }
}

function candidateById(decision: RoutingDecisionSnapshot, candidateId: string): RankedCandidate {
  const row = decision.rankedCandidates.find((entry) => entry.candidateId === candidateId)
  if (!row) {
    throw new Error(`candidate ${candidateId} missing from recommendation`)
  }
  return row
}

test('auto mode verifies each candidate profile and launches the winner with explicit args', async ({
  orcaPage,
  electronApp,
  seededRepoPath
}, testInfo) => {
  // Opt-in: this spec spawns the REAL `pi` binary, which resolves its session
  // directory from the OS account home (not the isolated E2E HOME) and, on a
  // host with real credentials, could run the prompt against a live account.
  test.skip(
    process.env.ORCA_E2E_REAL_PI !== '1',
    'Set ORCA_E2E_REAL_PI=1 to exercise the locally installed pi TUI'
  )
  test.setTimeout(300_000)
  const harness = await prepareWorktreeCreateHarness({
    page: orcaPage,
    electronApp,
    seededRepoPath
  })
  const evidence = await startScenarioEvidence({
    page: orcaPage,
    electronApp,
    slug: 'auto-evolve-verifiable-launch'
  })
  const runTag = String(Date.now())
  // pi writes sessions under the real account's ~/.pi (it resolves the home
  // dir from the OS account, not $HOME); matched dirs are removed in finally.
  const piSessionDirs: string[] = []
  try {
    // ── Seed the isolated HOME the identity readers and usage scanners see ──
    const seeded: SeededHome = { homeDir: path.join(harness.userDataDir, 'home') }
    seedPiAgent(seeded.homeDir)
    seedDevinAgent(seeded.homeDir)
    seedCodebuddyAgent(seeded.homeDir)
    writeJson(path.join(harness.userDataDir, 'agent-quota-routing.json'), routingConfig())

    // Warm the pi usage scan so the soft-budget pool reports a real reading.
    await orcaPage.evaluate(async () => {
      await window.api.piUsage.setEnabled({ enabled: true })
      await window.api.piUsage.refresh({ force: true })
    })
    await expect
      .poll(
        async () =>
          orcaPage.evaluate(async () => {
            const state = await window.api.piUsage.getScanState()
            return state.hasAnyPiData === true
          }),
        { timeout: 30_000 }
      )
      .toBe(true)

    const status = await orcaPage.evaluate(async () => window.api.quotaRouting.reloadConfig())
    expect(status.configLoaded).toBe(true)
    expect(status.configError).toBeNull()

    // ── recommend(mode:'auto'): per-candidate gate verdicts ──────────────────
    const decision = await orcaPage.evaluate(async () =>
      window.api.quotaRouting.recommend({ mode: 'auto' })
    )
    await evidence.capture(
      '01-scenario-quota-recommendation.png',
      'recommend(mode:auto) ranked candidates after per-profile gate verification.'
    )

    const good = candidateById(decision, 'pi:e2e-good')
    const bad = candidateById(decision, 'pi:e2e-bad')
    const devin = candidateById(decision, 'devin:e2e')
    const codebuddy = candidateById(decision, 'codebuddy:e2e')
    const antigravity = candidateById(decision, 'antigravity:e2e')

    expect(good.eligible).toBe(true)
    expect(good.skipReasons).toEqual([])
    expect(decision.selectedCandidateId).toBe('pi:e2e-good')

    // Same agent, unverifiable profile: per-candidate, not per-agent, gating.
    expect(bad.skipReasons).toContain('launch_path_unverified')
    // Verified profiles whose pools lack quota evidence: held by admission,
    // never by the launch-path gate.
    for (const row of [devin, codebuddy]) {
      expect(row.skipReasons).not.toContain('launch_path_unverified')
      expect(row.eligible).toBe(false)
    }
    // Antigravity has no verifiable launch spec at all: fail-closed.
    expect(antigravity.skipReasons).toContain('launch_path_unverified')

    // ── rpc.py --auto-refill: host binds the recommendation and launches ─────
    const paramsPath = writeAutoEvolveCreateParams(
      testInfo.outputPath(`auto-evolve-create-params-${runTag}.json`),
      buildAutoEvolveCreateParams({
        repoId: harness.repoId,
        baseSha: seededBaseSha(seededRepoPath),
        name: `issue-324-autoevolve-${runTag}`,
        clientMutationId: `issue-324-autoevolve-${runTag}`,
        startupAgent: 'pi',
        startupPrompt: 'Issue 324 E2E: auto-evolve verifiable launch; report ready.',
        issue: ISSUE
      })
    )
    const stateDir = testInfo.outputPath(`auto-evolve-intents-${runTag}`)
    const outputPath = testInfo.outputPath(`auto-evolve-receipt-${runTag}.txt`)
    const command = visibleCommand({
      command: [
        'echo AUTO_EVOLVE_SKILL_EXECUTE',
        `; python3 ${shellQuote(SKILL_RPC_PATH)}`,
        '--metadata',
        shellQuote(harness.metadataPath),
        '--runtime-id',
        shellQuote(harness.runtimeId),
        '--method',
        'worktree.create',
        '--params-file',
        shellQuote(paramsPath),
        '--execute',
        '--auto-refill',
        '--state-dir',
        shellQuote(stateDir),
        '--timeout',
        '180',
        '--delivery-timeout',
        '25',
        '--delivery-poll',
        '2',
        '--identity-timeout',
        '10'
      ].join(' '),
      outputPath,
      grepPattern: 'AUTO_EVOLVE|launch_unconfirmed|auto_launch',
      doneMarker: 'AUTO_EVOLVE_END'
    })
    await execInTerminal(orcaPage, harness.shellPtyId, command)

    // The unauthenticated pi cannot publish agent-status turns, so rpc.py ends in
    // launch_unconfirmed AFTER the create receipt and intent are durable.
    // Wait for the intent + response evidence files instead of the exit code.
    await expect
      .poll(
        () => {
          try {
            return readdirSync(stateDir).filter((name) => name.endsWith('.response.json'))
          } catch {
            return []
          }
        },
        { timeout: 120_000 }
      )
      .not.toEqual([])

    const stateFiles = readdirSync(stateDir)
    const intentName = stateFiles.find(
      (name) => name.endsWith('.json') && !name.includes('.response') && !name.includes('.identity')
    )
    const responseName = stateFiles.find((name) => name.endsWith('.response.json'))
    expect(intentName, 'auto-evolve intent file').toBeTruthy()
    expect(responseName, 'auto-evolve create response file').toBeTruthy()

    type AutoEvolveIntent = {
      recommendation?: { candidateId?: string; agent?: string; modelId?: string }
    }
    const intent: AutoEvolveIntent = JSON.parse(
      readFileSync(path.join(stateDir, String(intentName)), 'utf8')
    )
    expect(intent.recommendation?.candidateId).toBe('pi:e2e-good')
    expect(intent.recommendation?.agent).toBe('pi')
    expect(intent.recommendation?.modelId).toBe('deepseek/deepseek-v4-pro')

    const receipt: CliReceipt = JSON.parse(
      readFileSync(path.join(stateDir, String(responseName)), 'utf8')
    )
    const worktreeId = receipt.result?.worktree?.id
    expect(worktreeId, 'created worktree id').toBeTruthy()
    if (worktreeId) {
      harness.createdWorktreeIds.push(worktreeId)
    }
    const agentHandle = receipt.result?.agentTerminalHandle
    expect(agentHandle, 'agent terminal handle').toBeTruthy()

    // ── The launch itself: pi's own records prove the bound model ───────────
    // agentCmdOverrides are forbidden on this path, so the REAL pi binary ran
    // with the bound args; the account default is deepseek-flash while the
    // bound model is deepseek-v4-pro, making both observations unambiguous.
    await expect
      .poll(() => agentTail(harness.userDataDir, String(agentHandle)), { timeout: 45_000 })
      .toContain('deepseek-v4-pro')

    // ── Post-launch model: pi's own session record proves the bound model ───
    const piSessionsRoot = path.join(os.homedir(), '.pi', 'agent', 'sessions')
    let sessionDirName: string | undefined
    await expect
      .poll(
        () => {
          try {
            sessionDirName = readdirSync(piSessionsRoot).find((dir) =>
              dir.includes(`issue-324-autoevolve-${runTag}`)
            )
            return sessionDirName
          } catch {
            return undefined
          }
        },
        { timeout: 60_000 }
      )
      .toBeTruthy()
    const sessionDir = path.join(piSessionsRoot, String(sessionDirName))
    piSessionDirs.push(sessionDir)
    const sessionFile = readdirSync(sessionDir)
      .filter((name) => name.endsWith('.jsonl'))
      .sort()
      .at(-1)
    expect(sessionFile, 'pi session jsonl').toBeTruthy()
    const sessionText = readFileSync(path.join(sessionDir, String(sessionFile)), 'utf8')
    await testInfo.attach('pi-session.jsonl', { body: sessionText })
    expect(sessionText).toContain('"modelId":"deepseek-v4-pro"')

    await openWorkspace(orcaPage, String(worktreeId))
    await evidence.capture(
      '02-scenario-autoevolve-workspace.png',
      'The auto-evolve worktree after the host launched pi with the bound --model args.'
    )

    // The agent PTY tail from the original workspace shell: whatever the real
    // pi TUI painted (an auth/provider prompt is expected — no credentials).
    await openWorkspace(orcaPage, harness.originalWorktreeId)
    await execInTerminal(
      orcaPage,
      harness.shellPtyId,
      `${cliPrefix(harness.userDataDir)} terminal read --terminal ${shellQuote(String(agentHandle))} --limit 40 --json`
    )
    await waitForTerminalOutput(orcaPage, '"handle"', 20_000)
    await evidence.capture(
      '03-scenario-agent-pty-tail.png',
      'terminal.read of the launched agent handle.'
    )

    await evidence.finish({
      slug: 'auto-evolve-verifiable-launch',
      issue: ISSUE,
      command: SKILL_COMMAND,
      notCaptured: [
        "A completed pi model turn and launchOutcome identity verification: the isolated HOME has no pi credentials, so rpc.py stops at launch_unconfirmed after the create receipt — the verified boundary is recommend gating, pi's TUI painting the bound model, and pi's own session model_change record naming deepseek-v4-pro (not the account default deepseek-flash).",
        'Real provider quota: the pi soft-budget reading comes from a seeded ~/.pi usage session, not a live supplier; pi credentials are absent by design.'
      ],
      note: 'the visible command is scripts/rpc.py --execute --auto-refill'
    })
  } finally {
    for (const dir of piSessionDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    await evidence.abort()
    await harness.cleanup()
  }
})

const SKILL_COMMAND =
  'ORCA_E2E_REAL_PI=1 npx playwright test --config tests/playwright.config.ts --project=electron-headless tests/e2e/auto-evolve-verifiable-launch.spec.ts --workers=1'
