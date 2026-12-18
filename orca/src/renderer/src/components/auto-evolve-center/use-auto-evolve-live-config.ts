import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type {
  AutoEvolveLiveConfig,
  AutoEvolveLiveRequest,
  AutoEvolveLiveResult,
  AutoEvolveLiveRunRecord,
  AutoEvolveLiveSnapshot,
  AutoEvolveLiveValidation
} from '../../../../shared/auto-evolve-center-types'

const POLL_INTERVAL_MS = 20_000
const CLOCK_TICK_MS = 5_000

export type AutoEvolveLiveStatus = 'loading' | 'ready' | 'unconfigured' | 'error'

export type AutoEvolveLiveConfigModel = {
  status: AutoEvolveLiveStatus
  snapshot: AutoEvolveLiveSnapshot | null
  validation: AutoEvolveLiveValidation | null
  lastRun: AutoEvolveLiveRunRecord | null
  error: string | null
  now: number
  pending: ReadonlySet<string>
  refresh: () => Promise<void>
  save: (live: AutoEvolveLiveConfig) => Promise<boolean>
  reset: () => Promise<boolean>
  renew: () => Promise<boolean>
  pause: () => Promise<boolean>
  resume: () => Promise<boolean>
  validate: () => Promise<boolean>
  run: (mode: 'dry-run' | 'execute', confirmed?: boolean) => Promise<boolean>
  exportSnapshot: () => Promise<void>
}

function liveApi(): NonNullable<Window['api']>['autoEvolveCenter']['live'] | undefined {
  return window.api?.autoEvolveCenter?.live
}

export function useAutoEvolveLiveConfig(enabled = true): AutoEvolveLiveConfigModel {
  const [status, setStatus] = useState<AutoEvolveLiveStatus>('loading')
  const [snapshot, setSnapshot] = useState<AutoEvolveLiveSnapshot | null>(null)
  const [validation, setValidation] = useState<AutoEvolveLiveValidation | null>(null)
  const [lastRun, setLastRun] = useState<AutoEvolveLiveRunRecord | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const pendingRef = useRef<Set<string>>(new Set())

  const applyResult = useCallback((result: AutoEvolveLiveResult | null): boolean => {
    if (result === null || result.status === 'unconfigured') {
      setStatus('unconfigured')
      setSnapshot(null)
      return false
    }
    setStatus('ready')
    setSnapshot(result.snapshot)
    setError(null)
    if (result.validation) {
      setValidation(result.validation)
    }
    if (result.run) {
      setLastRun(result.run)
    }
    return true
  }, [])

  const refresh = useCallback(async () => {
    const api = liveApi()
    if (!api) {
      setStatus('unconfigured')
      setSnapshot(null)
      return
    }
    try {
      const result = await api({ action: 'snapshot' })
      applyResult(result)
    } catch (cause) {
      setStatus('error')
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [applyResult])

  useEffect(() => {
    if (!enabled) {
      return
    }
    void refresh()
    const poll = window.setInterval(() => void refresh(), POLL_INTERVAL_MS)
    const tick = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void refresh()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(poll)
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [enabled, refresh])

  const runAction = useCallback(
    async (key: string, request: AutoEvolveLiveRequest): Promise<boolean> => {
      if (pendingRef.current.has(key) || liveApi() === undefined) {
        return false
      }
      pendingRef.current.add(key)
      setPending(new Set(pendingRef.current))
      try {
        const result = await liveApi()?.(request)
        const ok = applyResult(result ?? null)
        if (!ok && result?.status === 'unconfigured') {
          toast.error(
            translate(
              'auto.components.auto-evolve-center.live.unconfigured',
              'Auto Evolve is not configured on this host.'
            )
          )
        }
        return ok
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        setError(message)
        toast.error(message)
        return false
      } finally {
        pendingRef.current.delete(key)
        setPending(new Set(pendingRef.current))
      }
    },
    [applyResult]
  )

  const save = useCallback(
    async (live: AutoEvolveLiveConfig) => {
      const ok = await runAction('save', {
        action: 'save',
        live: live as unknown as Partial<AutoEvolveLiveConfig> & Record<string, unknown>
      })
      if (ok) {
        setValidation(null)
      }
      return ok
    },
    [runAction]
  )
  const reset = useCallback(() => runAction('reset', { action: 'reset' }), [runAction])
  const renew = useCallback(() => runAction('renew', { action: 'renew' }), [runAction])
  const pause = useCallback(() => runAction('pause', { action: 'pause' }), [runAction])
  const resume = useCallback(() => runAction('resume', { action: 'resume' }), [runAction])
  const validate = useCallback(() => {
    setValidation(null)
    return runAction('validate', { action: 'validate' })
  }, [runAction])
  const run = useCallback(
    (mode: 'dry-run' | 'execute', confirmed?: boolean) =>
      runAction('run', {
        action: 'run',
        mode,
        ...(confirmed ? { confirmed: true as const } : {})
      }),
    [runAction]
  )

  const exportSnapshot = useCallback(async () => {
    const api = liveApi()
    if (!api) {
      return
    }
    try {
      const result = await api({ action: 'export' })
      if (result.status !== 'ok') {
        return
      }
      const payload = JSON.stringify(result.snapshot, null, 2)
      if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
        const blob = new Blob([payload], { type: 'application/json' })
        const href = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = href
        link.download = 'auto-evolve-live-snapshot.json'
        link.click()
        URL.revokeObjectURL(href)
      }
      toast.success(
        translate(
          'auto.components.auto-evolve-center.live.exported',
          'Read-only snapshot exported.'
        )
      )
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  return useMemo(
    () => ({
      status,
      snapshot,
      validation,
      lastRun,
      error,
      now,
      pending,
      refresh,
      save,
      reset,
      renew,
      pause,
      resume,
      validate,
      run,
      exportSnapshot
    }),
    [
      status,
      snapshot,
      validation,
      lastRun,
      error,
      now,
      pending,
      refresh,
      save,
      reset,
      renew,
      pause,
      resume,
      validate,
      run,
      exportSnapshot
    ]
  )
}
