import { mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ElectronApplication } from '@stablyai/playwright-test'
import { launchHeadlessPairedRuntimeHost } from './helpers/headless-paired-runtime-host'
import { expect, test } from './helpers/orca-app'

async function writePolicyFixture(app: ElectronApplication, policyId: string): Promise<void> {
  const { home, override, executable } = await app.evaluate(({ app }) => ({
    home: app.getPath('home'),
    override: process.env.PEER_COMPOSE_HOST_POLICY,
    executable: process.execPath
  }))
  expect(override).toBeUndefined()
  const dir = join(home, '.config', 'swarm')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'scheduler.json')
  const scheduler = JSON.stringify({
    schemaVersion: 1,
    peerTrialScheduler: { command: executable, args: [], inputSchema: 2 },
    controlPlane: { url: 'http://127.0.0.1:9', bearerFile: join(dir, 'bearer') }
  })
  writeFileSync(path, scheduler)
  const sha256 = createHash('sha256').update(scheduler).digest('hex')
  writeFileSync(
    join(dir, 'peer-compose-host-v1.json'),
    JSON.stringify({
      schemaVersion: 1,
      policyId,
      archiveRoot: dir,
      schedulerPolicies: [{ path, sha256 }],
      repos: [{ repoId: 'fixture-repo', scaffoldSha: null }],
      presets: [],
      approvedGrants: []
    })
  )
}

test('Peer compose reads the policy on the runtime that handles the request', async ({
  electronApp
}) => {
  const page = await electronApp.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  const host = await launchHeadlessPairedRuntimeHost()
  try {
    await writePolicyFixture(electronApp, 'desktop-policy')
    await writePolicyFixture(host.app, 'paired-runtime-policy')
    const results = await page.evaluate(async (pairingCode) => {
      const method = 'orchestration.peerComposeOptions'
      const params = { schemaVersion: 1 }
      const local = await window.api.runtime.call({ method, params })
      const { environment } = await window.api.runtimeEnvironments.addFromPairingCode({
        name: 'Peer policy host',
        pairingCode
      })
      const remote = await window.api.runtimeEnvironments.call({
        selector: environment.id,
        method,
        params
      })
      return [local, remote]
    }, host.offer.pairingUrl)
    expect(results).toMatchObject([
      { ok: true, result: { policy: { policyId: 'desktop-policy' } } },
      { ok: true, result: { policy: { policyId: 'paired-runtime-policy' } } }
    ])
  } finally {
    await host.dispose()
  }
})
