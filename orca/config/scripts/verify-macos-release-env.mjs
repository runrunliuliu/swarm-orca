#!/usr/bin/env node

// Why: extraResources points at one arch-agnostic helper path, so a host-only helper
// would be packaged into both slices. A universal release must not inherit the local
// single-arch switch.
if (process.env.ORCA_MAC_SINGLE_ARCH === '1') {
  console.error('ORCA_MAC_SINGLE_ARCH=1 builds host-only native helpers and cannot produce')
  console.error('a universal release package. Unset it before running build:mac:release.')
  process.exit(1)
}

const required = [
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
  'CSC_LINK',
  'CSC_KEY_PASSWORD'
]

const missing = required.filter((key) => {
  const value = process.env[key]
  return typeof value !== 'string' || value.trim().length === 0
})

if (missing.length > 0) {
  // Why: local developers still need ad-hoc builds for validation, but the
  // production release path must fail fast instead of silently shipping an
  // unsigned, unnotarized app that only looked successful in CI logs.
  console.error('Missing required macOS release signing environment variables:')
  for (const key of missing) {
    console.error(`- ${key}`)
  }
  console.error('')
  console.error('Use `pnpm build:mac` for local ad-hoc builds, or provide the')
  console.error('Developer ID + notarization credentials before running the')
  console.error('production release build.')
  process.exit(1)
}
