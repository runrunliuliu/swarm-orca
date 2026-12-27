/**
 * The fourteen numbers the M0 record freezes for an approved Board configuration
 * (`swarm/docs/design/peer-swarm-m0-decisions.md` §4.1).
 *
 * Why a shared module: the main-side schema, the Run store and the CLI's local `--body-file` pre-read
 * all need the same numbers, and a second copy is exactly how the enforced number and the documented
 * one drift. Only the values live here; the zod literals that refuse a different number stay in
 * `main/runtime/orchestration/board-config.ts`, which re-exports this object for its existing readers.
 */
export const BOARD_CONFIG_QUOTAS = {
  titleMaxBytes: 200,
  bodyMaxBytes: 32_768,
  maxTags: 8,
  tagMaxBytes: 32,
  maxPosts: 4_096,
  maxBodyBytesTotal: 134_217_728,
  maxAccessRows: 100_000,
  maxAccessBytes: 67_108_864,
  maxAccessRowBytes: 16_384,
  maxPostsPerWorkerPerWindow: 10,
  maxAccessesPerWorkerPerWindow: 120,
  rateWindowSeconds: 60,
  listDefaultLimit: 50,
  listMaxLimit: 200
} as const

export type BoardConfigQuotaValues = typeof BOARD_CONFIG_QUOTAS

/**
 * `boardConfig` schemaVersion 2 raises only the Run-cumulative totals; every per-post, per-window
 * and list bound stays byte-identical to V1 so an older CLI's local pre-read cannot disagree with
 * the enforced server quota (`peer-long-horizon` README §4.1.1).
 */
export const BOARD_CONFIG_QUOTAS_V2 = {
  ...BOARD_CONFIG_QUOTAS,
  maxPosts: 16_384,
  maxBodyBytesTotal: 536_870_912,
  maxAccessRows: 400_000,
  maxAccessBytes: 268_435_456
} as const

export type BoardConfigQuotaValuesV2 = typeof BOARD_CONFIG_QUOTAS_V2
