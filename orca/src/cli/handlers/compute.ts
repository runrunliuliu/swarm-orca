import type { CommandHandler } from '../dispatch'
import { readOrcaCliVersion } from '../cli-version'
import { ComputeService } from '../../main/compute/compute-service'
import { serveComputeMcpStdio } from '../../main/compute/compute-mcp-server'

export const COMPUTE_HANDLERS: Record<string, CommandHandler> = {
  'compute mcp': async () => {
    const service = new ComputeService()
    await serveComputeMcpStdio(service, process.stdin, process.stdout, {
      name: 'orca-compute',
      version: readOrcaCliVersion() ?? 'unknown'
    })
  }
}
