import { translate } from '@/i18n/i18n'
import type { AutoEvolveGoalRankRow, AutoEvolveGoalsProject } from '../../../../shared/auto-evolve-center-types'
import {
  agentJudgementVersions,
  goalPriorityPillClass,
  goalVersionLabel
} from './auto-evolve-goals-model'

const RANKING_COLUMNS =
  'grid-cols-[64px_minmax(0,1fr)_minmax(min(220px,35%),1.15fr)_minmax(0,1.2fr)]'

function RankShift({ row }: { row: AutoEvolveGoalRankRow }): React.JSX.Element {
  if (!row.admitted) {
    return <span className="ae-pill ae-pill--danger ae-pill--xs">未准入</span>
  }
  return (
    <span className="flex items-baseline gap-1.5">
      <span
        className={
          row.headChange === 'promoted'
            ? 'text-[12px] font-semibold tabular-nums text-status-success'
            : 'text-[12px] font-semibold tabular-nums text-foreground/90'
        }
      >
        #{row.goalRank}
      </span>
      <span className="text-[10.5px] tabular-nums text-muted-foreground">
        ← #{row.baselineRank}
      </span>
    </span>
  )
}

function RankGoalTag({ row }: { row: AutoEvolveGoalRankRow }): React.JSX.Element {
  if (!row.admitted) {
    return (
      <span className="flex flex-col gap-0.5">
        <span className="ae-pill ae-pill--neutral ae-pill--xs w-fit">
          {translate('auto.components.auto-evolve-center.goals.notAdmittedTag', '不参与重排')}
        </span>
        <span className="text-[10.5px] text-muted-foreground">
          {translate('auto.components.auto-evolve-center.goals.notAdmittedSub', '未授权 / 硬排除')}
        </span>
      </span>
    )
  }
  const primary = row.primaryGoal
  if (row.deferred) {
    return (
      <span className="flex flex-col gap-0.5">
        <span className="ae-pill ae-pill--warning ae-pill--xs w-fit">
          {translate('auto.components.auto-evolve-center.goals.deferredHit', '暂缓')}
        </span>
        <span className="text-[10.5px] text-muted-foreground">
          {row.deferredReason ??
            translate('auto.components.auto-evolve-center.goals.deferredGeneric', '命中暂缓规则')}
        </span>
      </span>
    )
  }
  if (!primary) {
    return (
      <span className="flex flex-col gap-0.5">
        <span className="ae-pill ae-pill--neutral ae-pill--xs w-fit">—</span>
        <span className="text-[10.5px] text-muted-foreground">
          {translate('auto.components.auto-evolve-center.goals.unmatched', '无目标关联')}
        </span>
      </span>
    )
  }
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span
        className={`ae-pill ae-pill--xs ae-pill--multiline w-fit ${goalPriorityPillClass(primary.priority)}`}
      >
        {primary.priority} · {primary.title}
      </span>
      <span className="text-[10.5px] text-muted-foreground">
        {translate('auto.components.auto-evolve-center.goals.goalVersion', '目标版本 {{version}}', {
          version: goalVersionLabel(row.goalVersion)
        })}
      </span>
    </span>
  )
}

function rankReason(row: AutoEvolveGoalRankRow): string {
  if (!row.admitted) {
    return row.reasons.length > 0
      ? row.reasons.join(', ')
      : translate(
          'auto.components.auto-evolve-center.goals.guardrailReason',
          '高目标匹配不得绕过准入与授权边界'
        )
  }
  if (row.deferred && row.deferredReason) {
    return row.deferredReason
  }
  // AE-G4: concrete provenance first — the rank judge's own reason, the goal
  // match vias, then the goals version each agent judgement was stamped with
  // (null = legacy unversioned annotation, shown as such, never as current).
  const segments: string[] = []
  if (row.rankReason) {
    segments.push(row.rankReason)
  }
  const via = row.matchedGoals
    .flatMap((goal) => goal.via.map((term) => `${goal.id}:${term}`))
    .slice(0, 3)
    .join(' · ')
  if (via) {
    segments.push(via)
  }
  const judged = [...new Set(agentJudgementVersions(row))]
  if (judged.length > 0) {
    segments.push(
      translate('auto.components.auto-evolve-center.goals.judgementVersions', '判定 {{versions}}', {
        versions: judged
          .map((version) => (version === null ? '未标注' : goalVersionLabel(version)))
          .join(', ')
      })
    )
  }
  if (segments.length > 0) {
    return segments.join(' · ')
  }
  if (row.headChange === 'promoted') {
    return translate(
      'auto.components.auto-evolve-center.goals.promotedReason',
      '排名上升：目标排序高于规则基线'
    )
  }
  if (row.headChange === 'demoted') {
    return translate(
      'auto.components.auto-evolve-center.goals.demotedReason',
      '排名下降：目标排序低于规则基线'
    )
  }
  return translate('auto.components.auto-evolve-center.goals.sameReason', '规则基线顺序保留')
}

/** AE-14 comparison table: goal-driven rank vs rule baseline for one snapshot.
 *  Only `admitted` rows reorder; everything else is listed with its exclusion
 *  reason so a goal hit can never be mistaken for admission. */
export function GoalsRankingTable({
  project
}: {
  project: AutoEvolveGoalsProject
}): React.JSX.Element {
  const ranking = project.comparison?.ranking ?? []
  return (
    <div className="flex flex-col">
      <div
        className={`grid ${RANKING_COLUMNS} items-center gap-3 border-b border-[var(--ae-line)] px-1 pb-1.5 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground`}
      >
        <span>{translate('auto.components.auto-evolve-center.goals.colRank', 'Rank')}</span>
        <span>
          {translate('auto.components.auto-evolve-center.goals.colCandidate', 'Candidate')}
        </span>
        <span>{translate('auto.components.auto-evolve-center.goals.colGoal', 'Goal')}</span>
        <span>{translate('auto.components.auto-evolve-center.goals.colReason', 'Reason')}</span>
      </div>
      <ul className="ae-rows flex flex-col">
        {ranking.map((row) => (
          <li
            key={row.issue}
            className={`grid ${RANKING_COLUMNS} items-start gap-3 px-1 py-2.5 ${
              row.admitted ? '' : 'opacity-70'
            }`}
          >
            <RankShift row={row} />
            <div className="min-w-0">
              <div className="flex items-baseline gap-2 text-[12.5px]">
                <span className="font-mono text-[11px] text-muted-foreground">#{row.issue}</span>
                <span className="truncate font-medium text-foreground/90">{row.title ?? ''}</span>
              </div>
              <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                {row.admitted
                  ? translate(
                      'auto.components.auto-evolve-center.goals.candSub',
                      '已准入 · 规则基线 #{{rank}}',
                      { rank: row.baselineRank }
                    )
                  : translate(
                      'auto.components.auto-evolve-center.goals.candSubBlocked',
                      '未准入（{{state}}）· {{reasons}}',
                      { state: row.state ?? '—', reasons: row.reasons.join(', ') || '—' }
                    )}
              </div>
            </div>
            <RankGoalTag row={row} />
            <div className="text-[11px] leading-snug text-muted-foreground">{rankReason(row)}</div>
          </li>
        ))}
      </ul>
    </div>
  )
}
