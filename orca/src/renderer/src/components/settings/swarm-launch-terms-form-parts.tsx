import type React from 'react'
import { Label } from '../ui/label'
import { cn } from '@/lib/utils'
import type { SwarmTermGrant } from '../../../../shared/swarm-launch-terms'

/**
 * The small pieces the launch-terms form is built from: the field grammar and the three-answer
 * grant vocabulary. The date-picker conversions live with the rest of the value formatting in
 * `shared/swarm-launch-term-format.ts`, so they can be tested without React.
 */

export const CONTROL_CLASS = cn(
  'h-7 rounded-md border border-input bg-input/30 px-2 text-xs outline-none',
  'focus:border-ring focus:ring-[3px] focus:ring-ring/50'
)

/** The eight independent action answers. `mergeTargetBranch` is not a grant, it is its value. */
export const GRANT_FIELDS = [
  'deliver',
  'openPullRequest',
  'merge',
  'publishControlPlane',
  'switchControlPlanePointer',
  'restartService',
  'startIsolatedDevRuntime',
  'productionRuntimeContrast'
] as const

export type SwarmTermGrantField = (typeof GRANT_FIELDS)[number]

/** A `<select>` hands back a plain string; anything that is not an answer stays "not confirmed". */
export function readGrant(value: string): SwarmTermGrant {
  return value === 'allow' || value === 'forbid' ? value : 'unset'
}

export function Group({
  title,
  children
}: {
  title: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <fieldset className="space-y-2 rounded-md border border-border/60 p-3">
      <legend className="px-1 text-xs font-medium text-muted-foreground">{title}</legend>
      {children}
    </fieldset>
  )
}

export function Field({
  label,
  htmlFor,
  children
}: {
  label: string
  htmlFor: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={htmlFor} className="min-w-0 flex-1 text-xs font-normal">
        {label}
      </Label>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

/** One row of explanation plus the messages for the fields it belongs to. */
export function Help({
  text,
  issues
}: {
  text: string
  issues: string[]
}): React.JSX.Element | null {
  if (!text && issues.length === 0) {
    return null
  }
  return (
    <div className={cn('space-y-0.5 text-xs', issues.length > 0 && 'text-destructive')}>
      {text ? <p className="text-muted-foreground">{text}</p> : null}
      {issues.map((message) => (
        <p key={message} role="alert">
          {message}
        </p>
      ))}
    </div>
  )
}
