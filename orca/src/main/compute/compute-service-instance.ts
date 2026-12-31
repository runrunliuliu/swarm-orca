import { ComputeService } from './compute-service'

let sharedComputeService: ComputeService | undefined

/**
 * Process-wide service for the Electron main process and `orca serve`: one
 * ownership store view, one set of provider transports, one watchdog target.
 */
export function getSharedComputeService(): ComputeService {
  sharedComputeService ??= new ComputeService()
  return sharedComputeService
}

export async function disposeSharedComputeService(): Promise<void> {
  const service = sharedComputeService
  sharedComputeService = undefined
  await service?.dispose()
}
