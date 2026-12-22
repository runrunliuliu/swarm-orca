import { existsSync } from 'node:fs'
import { E2E_TEST_REPO_PATH_FILE_ENV, TEST_REPO_PATH_FILE } from './global-setup'
import { createSeededTestRepo } from './helpers/seeded-test-repo'

import teardown from './global-teardown'

export default function setup(): () => void {
  if (
    process.env.ORCA_BACKGROUND_LAUNCH !== '1' ||
    process.env.ORCA_E2E_FORCE_HEADFUL === '1' ||
    process.env.ORCA_E2E_HEADFUL === '1' ||
    process.env.ORCA_CAPTURE_EVIDENCE !== '1' ||
    process.env[E2E_TEST_REPO_PATH_FILE_ENV] ||
    existsSync(TEST_REPO_PATH_FILE)
  ) {
    throw new Error(
      'Agent acceptance requires fresh isolated fixtures and background evidence capture'
    )
  }
  if (
    ['out/main/index.js', 'out/preload/index.js', 'out/cli/index.js'].some(
      (file) => !existsSync(file)
    )
  ) {
    throw new Error(
      'Build the local Electron app in e2e mode and compile its CLI before acceptance'
    )
  }
  process.env[E2E_TEST_REPO_PATH_FILE_ENV] = TEST_REPO_PATH_FILE
  createSeededTestRepo()
  return teardown
}
