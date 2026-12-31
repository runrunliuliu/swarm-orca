import {
  ComputeActionParams,
  ComputeGuardrailsSetParams,
  ComputeProvidersParams
} from '../../../../shared/rpc-contract/compute-params'
import { getSharedComputeService } from '../../../compute/compute-service-instance'
import { defineMethod } from '../core'

function service() {
  return getSharedComputeService()
}

// One RPC method per CLI action keeps the wire surface 1:1 with
// `orca compute <action>`; params stay open-ended for providerOptions.
export const COMPUTE_METHODS = [
  defineMethod({
    name: 'compute.providers',
    params: ComputeProvidersParams,
    handler: () => service().providers()
  }),
  defineMethod({
    name: 'compute.capabilities',
    params: ComputeActionParams,
    handler: (params) => service().capabilities(params)
  }),
  defineMethod({
    name: 'compute.doctor',
    params: ComputeActionParams,
    handler: (params) => service().doctor(params)
  }),
  defineMethod({
    name: 'compute.auth',
    params: ComputeActionParams,
    handler: (params) => service().auth(params)
  }),
  defineMethod({
    name: 'compute.up',
    params: ComputeActionParams,
    handler: (params) => service().up(params)
  }),
  defineMethod({
    name: 'compute.list',
    params: ComputeActionParams,
    handler: (params) => service().list(params)
  }),
  defineMethod({
    name: 'compute.down',
    params: ComputeActionParams,
    handler: (params) => service().down(params)
  }),
  defineMethod({
    name: 'compute.sync',
    params: ComputeActionParams,
    handler: (params) => service().sync(params)
  }),
  defineMethod({
    name: 'compute.run',
    params: ComputeActionParams,
    handler: (params) => service().run(params)
  }),
  defineMethod({
    name: 'compute.job',
    params: ComputeActionParams,
    handler: (params) => service().job(params)
  }),
  defineMethod({
    name: 'compute.pull',
    params: ComputeActionParams,
    handler: (params) => service().pull(params)
  }),
  defineMethod({
    name: 'compute.quota',
    params: ComputeActionParams,
    handler: (params) => service().quota(params)
  }),
  defineMethod({
    name: 'compute.ownership',
    params: ComputeProvidersParams,
    handler: () => service().ownership()
  }),
  defineMethod({
    name: 'compute.guardrails.get',
    params: ComputeProvidersParams,
    handler: () => service().getGuardrails() ?? null
  }),
  defineMethod({
    name: 'compute.guardrails.set',
    params: ComputeGuardrailsSetParams,
    handler: (params) => {
      service().setGuardrails(params)
      return service().getGuardrails() ?? null
    }
  })
]
