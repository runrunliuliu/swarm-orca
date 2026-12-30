import { useEffect, useState } from 'react'
import { useAppStore } from '@/store'
import type { AutoEvolveNavigation } from '@/store/slices/ui/ui-slice-contract-core'
import { AutoEvolveCenterPage } from './AutoEvolveCenterPage'
import type { RequestedDecisionTarget } from './DecisionStream'
import { returnToAutoEvolveOrigin } from './auto-evolve-navigation'
import { type AutoEvolveCenterModel, useAutoEvolveCenter } from './use-auto-evolve-center'

export default function AutoEvolvePage(): React.JSX.Element {
  const model = useAutoEvolveCenter()
  const navigation = useAppStore((state) => state.autoEvolveNavigation)
  // Repeating the same deep link must reselect its target and discard stale refresh results.
  return <CenterVisit key={navigation.nonce} model={model} navigation={navigation} />
}

function CenterVisit({
  model,
  navigation
}: {
  model: AutoEvolveCenterModel
  navigation: AutoEvolveNavigation & { nonce: number }
}): React.JSX.Element {
  const { refresh } = model
  const { returnLocation, nonce } = navigation
  const [view, setView] = useState(navigation.view)
  const [goalsRepoId, setGoalsRepoId] = useState(navigation.goalsRepoId)
  const [requestedDecision, setRequestedDecision] = useState<RequestedDecisionTarget | null>(() =>
    navigation.decisionKey
      ? {
          key: navigation.decisionKey,
          signature: navigation.decisionSignature,
          question: navigation.decisionQuestion,
          openEvidence: navigation.openEvidence,
          refreshing: true,
          nonce
        }
      : null
  )

  useEffect(() => {
    let cancelled = false
    const finish = (ok: boolean): void => {
      if (!cancelled) {
        setRequestedDecision((current) =>
          current ? { ...current, refreshing: false, refreshFailed: !ok } : null
        )
      }
    }
    void refresh().then(finish, () => finish(false))
    return () => {
      cancelled = true
    }
  }, [refresh])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col px-5 pt-1.5 pb-4 md:px-8 md:pb-5">
      <AutoEvolveCenterPage
        model={model}
        view={view}
        onViewChange={(nextView, repoId) => {
          setView(nextView)
          if (repoId) {
            setGoalsRepoId(repoId)
          }
        }}
        goalsFocusRepoId={goalsRepoId}
        activityStop={navigation.activityStop}
        requestedDecision={requestedDecision}
        onDismissRequestedDecision={() => setRequestedDecision(null)}
        returnLocation={returnLocation}
        onReturnToOrigin={returnLocation ? () => returnToAutoEvolveOrigin(returnLocation) : undefined}
      />
    </div>
  )
}
