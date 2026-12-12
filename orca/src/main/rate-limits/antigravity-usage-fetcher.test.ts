import { describe, expect, it, vi } from 'vitest'
import { runProcess } from '../../shared/child-process/run-process'
import {
  fetchAntigravityCliRateLimits,
  parseAntigravityCliUsageJson
} from './antigravity-usage-fetcher'

vi.mock('../../shared/child-process/run-process', () => ({ runProcess: vi.fn() }))

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              window: 'weekly',
              remaining_fraction: 0.4848,
              reset_time: '2026-12-13T05:16:36Z'
            },
            {
              id: 'gemini-5h',
              window: '5h',
              remaining_fraction: 0.7532,
              reset_time: '2026-12-11T12:21:12Z'
            }
          ]
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              window: 'weekly',
              remaining_fraction: 0.8092,
              reset_time: '2026-12-17T09:21:31Z'
            },
            {
              id: '3p-5h',
              window: '5h',
              remaining_fraction: 1
            }
          ]
        }
      ]
    }
  }
})

describe('antigravity-usage-fetcher', () => {
  it('rejects partial output on timeout even if the process exits successfully', async () => {
    vi.mocked(runProcess).mockResolvedValueOnce({
      code: 0,
      signal: null,
      timedOut: true,
      stdout: SAMPLE_AGY_USAGE_JSON,
      stderr: ''
    })
    const result = await fetchAntigravityCliRateLimits()
    expect(runProcess).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 30_000 }))
    expect(result).toMatchObject({ status: 'error', session: null, error: expect.any(String) })
  })

  it('parses agy usage --json into session, weekly, and named buckets', () => {
    const now = Date.UTC(2026, 11, 11, 9, 0)
    const parsed = parseAntigravityCliUsageJson(SAMPLE_AGY_USAGE_JSON, now)
    expect(parsed).not.toBeNull()
    expect(parsed?.provider).toBe('antigravity')
    expect(parsed?.status).toBe('ok')
    expect(parsed?.session?.usedPercent).toBe(25)
    expect(parsed?.session?.windowMinutes).toBe(300)
    expect(parsed?.session?.resetsAt).toBe(Date.parse('2026-12-11T12:21:12Z'))
    expect(parsed?.weekly?.usedPercent).toBe(52)
    expect(parsed?.weekly?.windowMinutes).toBe(10_080)
    expect(parsed?.buckets?.map((bucket) => [bucket.name, bucket.usedPercent])).toEqual([
      ['gemini-weekly', 52],
      ['gemini-5h', 25],
      ['3p-weekly', 19],
      ['3p-5h', 0]
    ])
  })

  it('returns null for malformed or non-success payloads', () => {
    expect(parseAntigravityCliUsageJson('not json')).toBeNull()
    expect(parseAntigravityCliUsageJson(JSON.stringify({ status: 'ERROR' }))).toBeNull()
  })
})
