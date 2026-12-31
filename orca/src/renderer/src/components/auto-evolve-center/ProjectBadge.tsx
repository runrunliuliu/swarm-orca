import type { CSSProperties } from 'react'
import { autoEvolveProjectKey, autoEvolveProjectLabel } from './auto-evolve-project-filter'
import { cn } from '@/lib/utils'

const PROJECT_COLORS = [
  'var(--color-emerald-500)',
  'var(--color-indigo-500)',
  'var(--color-violet-500)',
  'var(--color-sky-500)',
  'var(--color-teal-500)',
  'var(--color-pink-500)',
  'var(--color-amber-500)',
  'var(--color-rose-500)'
] as const

export function autoEvolveProjectColor(repo: string): string {
  let hash = 0
  for (const char of autoEvolveProjectKey(repo)) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  }
  return PROJECT_COLORS[hash % PROJECT_COLORS.length]
}

export function ProjectDot({
  repo,
  className,
  style
}: {
  repo: string
  className?: string
  style?: CSSProperties
}) {
  return (
    <span
      aria-hidden="true"
      className={cn('ae-project-dot', className)}
      style={{ backgroundColor: autoEvolveProjectColor(repo), ...style }}
      data-repo={autoEvolveProjectKey(repo)}
    />
  )
}

export function ProjectBadge({
  repo,
  project,
  label,
  className,
  compact = false,
  style
}: {
  repo: string
  project?: string | null
  label?: string
  className?: string
  compact?: boolean
  style?: CSSProperties
}) {
  const text = label ?? autoEvolveProjectLabel(repo, project)
  const color = autoEvolveProjectColor(repo)
  const badgeStyle: CSSProperties = {
    color,
    backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
    boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 30%, transparent)`,
    ...style
  }
  return (
    <span
      className={cn('ae-project-badge', compact && 'ae-project-badge--compact', className)}
      style={badgeStyle}
      title={text}
      data-testid="project-badge"
      data-repo={autoEvolveProjectKey(repo)}
    >
      <ProjectDot repo={repo} className={compact ? 'ae-project-dot--compact' : undefined} />
      <span className="ae-project-badge__label">{text}</span>
    </span>
  )
}
