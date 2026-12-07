import { defineConfig } from '@stablyai/playwright-test'

/**
 * Fixture-only lane for the Runs layout check (issue #202).
 *
 * Not the suite's entry point: `playwright.config.ts` remains the one for real E2E. This config has
 * no global setup or teardown on purpose — it builds nothing and installs nothing; it launches the
 * `--mode e2e` build already in `out/` against the isolated app fixture. The per-test app fixture
 * still seeds a repo and opens a workspace (that shell is what narrows the detail pane), while the
 * four `orchestration.*` methods are answered with synthetic data. So a spec using this config is a
 * renderer fixture: real window, real CSS, synthetic replies.
 *
 *   DISPLAY=:97 ORCA_BACKGROUND_LAUNCH=1 ORCA_CAPTURE_EVIDENCE=1 \
 *     node node_modules/playwright/cli.js test --config tests/e2e/playwright.layout-fixture.config.ts \
 *     --workers=1 tests/e2e/runs-overview-container-layout.spec.ts
 */
export default defineConfig({
  // Relative to this file, which already lives in tests/e2e.
  testDir: '.',
  timeout: 180_000,
  workers: 1,
  retries: 0,
  reporter: 'list',
  // Why: a fixture that renders one static state has no use for a trace or a failure dump; the
  // lane's artefact is the screenshot it captures on purpose.
  use: { trace: 'off', screenshot: 'off', video: 'off' },
  projects: [
    {
      name: 'electron-headless',
      testMatch: '**/runs-overview-container-layout.spec.ts'
    }
  ]
})
