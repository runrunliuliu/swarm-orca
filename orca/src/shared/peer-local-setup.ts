export const LOCAL_PEER_POLICY_ID = 'orca-local-peer'

export type PeerLocalSetupOptions = {
  revision: string | null
  archiveRoot: string
  models: string[]
  model: string
  peers: number
  minutes: number
  submissions: number
  repos: { id: string; name: string }[]
}

export type PeerLocalSetupInput = {
  revision: string | null
  archiveRoot: string
  model: string
  peers: number
  minutes: number
  submissions: number
  repoId: string
  scaffoldSha: string
}
