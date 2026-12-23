import { defineConfig } from '@stablyai/playwright-test'
import base from './playwright.config'

export default defineConfig({
  ...base,
  projects: [
    {
      name: 'electron-headless',
      testMatch: '**/agent-acceptance.spec.ts',
      metadata: { orcaHeadful: false, agentAcceptance: true }
    }
  ],
  globalSetup: './e2e/agent-acceptance-setup.ts',
  globalTeardown: undefined,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  use: { ...base.use, trace: 'on' }
})
