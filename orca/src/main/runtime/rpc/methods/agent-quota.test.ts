import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoutingDecisionSnapshot } from '../../../../shared/agent-quota-routing-types'
import { eraseRpcMethods, isStreamingMethod, type RpcContext } from '../core'

const { getInstalledServiceMock } = vi.hoisted(() => ({
  getInstalledServiceMock: vi.fn()
}))

vi.mock('../../../quota-routing/service', () => ({
  getInstalledAgentQuotaRoutingService: getInstalledServiceMock
}))

import { AGENT_QUOTA_METHODS } from './agent-quota'

function recommendMethod() {
  const method = eraseRpcMethods(AGENT_QUOTA_METHODS).find(
    (candidate) => candidate.name === 'agent.quota.recommend'
  )
  if (!method || isStreamingMethod(method)) {
    throw new Error('Missing agent.quota.recommend method')
  }
  return method
}

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: agent.quota.recommend does not read RpcContext fields; only the installed routing service singleton is queried.
const CTX = {} as RpcContext

const EMPTY_SNAPSHOT: RoutingDecisionSnapshot = {
  schemaVersion: 1,
  decisionId: 'dec_empty',
  decidedAt: 1_700_000_000_000,
  mode: 'advisory',
  taskTier: 'standard',
  requiredCapabilities: [],
  selectedCandidateId: null,
  rankedCandidates: [],
  poolSnapshots: {}
}

describe('agent.quota.recommend RPC method', () => {
  beforeEach(() => {
    getInstalledServiceMock.mockReset()
  })

  it('forwards task tier and capabilities to the installed service', () => {
    const snapshot: RoutingDecisionSnapshot = { ...EMPTY_SNAPSHOT, decisionId: 'dec_svc' }
    const recommend = vi.fn(() => snapshot)
    getInstalledServiceMock.mockReturnValue({ recommend })
    const method = recommendMethod()
    const params = method.params!.parse({
      taskTier: 'heavy',
      requiredCapabilities: ['repo-write']
    })

    expect(method.handler(params, CTX)).toBe(snapshot)
    expect(recommend).toHaveBeenCalledExactlyOnceWith({
      taskTier: 'heavy',
      requiredCapabilities: ['repo-write']
    })
  })

  it('returns an empty advisory snapshot when no service is installed', () => {
    getInstalledServiceMock.mockReturnValue(null)
    const method = recommendMethod()
    const params = method.params!.parse({})

    const result = method.handler(params, CTX)
    expect(result).toMatchObject({
      schemaVersion: 1,
      mode: 'advisory',
      taskTier: 'standard',
      selectedCandidateId: null,
      rankedCandidates: [],
      poolSnapshots: {}
    })
  })

  it('rejects an unknown task tier at the params boundary', () => {
    const method = recommendMethod()
    expect(() => method.params!.parse({ taskTier: 'extreme' })).toThrow()
  })
})
