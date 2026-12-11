import { cn } from '@/lib/utils'

export type QuotaChipTone = 'neutral' | 'success' | 'warning' | 'danger'

const TONE_CLASS: Record<QuotaChipTone, string> = {
  neutral: 'border-border text-muted-foreground',
  success: 'border-status-success-border text-status-success',
  warning: 'border-status-warning-border text-status-warning',
  danger: 'border-destructive/40 text-destructive'
}

/** Compact inline metadata chip; deliberately not `Badge`, which owns its own shape and type. */
export function QuotaChip({
  children,
  tone = 'neutral',
  className
}: {
  children: React.ReactNode
  tone?: QuotaChipTone
  className?: string
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'inline-flex h-4 shrink-0 items-center rounded border px-1.5 text-[10px] leading-none whitespace-nowrap',
        TONE_CLASS[tone],
        className
      )}
    >
      {children}
    </span>
  )
}
