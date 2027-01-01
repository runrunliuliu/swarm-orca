import React from 'react'
import type { RuntimeMentoredPair, RuntimeMentoredPairList } from '@/lib/mentor-pair-persistence'

export type MentoredPairDirectoryKind = 'loading' | RuntimeMentoredPairList['kind']

export type MentoredPairDirectory = {
  kind: MentoredPairDirectoryKind
  pairs: RuntimeMentoredPair[]
  pairByRunId: ReadonlyMap<string, RuntimeMentoredPair>
  mentoredRunIds: ReadonlySet<string>
}

const LOADING: MentoredPairDirectory = {
  kind: 'loading',
  pairs: [],
  pairByRunId: new Map(),
  mentoredRunIds: new Set()
}

/** One host-scoped read of `orchestration.mentoredPairList`; tri-state stays tri-state. */
export function useMentoredPairDirectory(
  callMentoredPairList: () => Promise<RuntimeMentoredPairList>
): MentoredPairDirectory {
  const [directory, setDirectory] = React.useState<MentoredPairDirectory>(LOADING)

  React.useEffect(() => {
    let active = true
    setDirectory(LOADING)
    void callMentoredPairList()
      .then((result) => {
        if (!active) {
          return
        }
        const pairs = result.kind === 'ok' ? result.pairs : []
        const pairByRunId = new Map<string, RuntimeMentoredPair>()
        for (const pair of pairs) {
          if (!pairByRunId.has(pair.runId)) {
            pairByRunId.set(pair.runId, pair)
          }
        }
        setDirectory({
          kind: result.kind,
          pairs,
          pairByRunId,
          mentoredRunIds: new Set(pairByRunId.keys())
        })
      })
      .catch(() => {
        if (active) {
          setDirectory({
            kind: 'unavailable',
            pairs: [],
            pairByRunId: new Map(),
            mentoredRunIds: new Set()
          })
        }
      })
    return () => {
      active = false
    }
  }, [callMentoredPairList])

  return directory
}
