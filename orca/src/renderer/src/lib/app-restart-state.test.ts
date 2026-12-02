import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isIntentionalAppRestartInProgress, registerAppRestartTracking } from './app-restart-state'
import {
  ORCA_APP_RESTART_ABORTED_EVENT,
  ORCA_APP_RESTART_STARTED_EVENT
} from '../../../shared/app-restart-events'
import { ORCA_RENDERER_SHUTDOWN_CHECKPOINT_ABORTED_EVENT } from '../../../shared/renderer-shutdown-events'

type WindowEventStub = Pick<Window, 'addEventListener' | 'removeEventListener' | 'dispatchEvent'>

beforeEach(() => {
  const eventTarget = new EventTarget()
  vi.stubGlobal('window', {
    addEventListener: eventTarget.addEventListener.bind(eventTarget),
    removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget)
  } satisfies WindowEventStub)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('registerAppRestartTracking', () => {
  it('tracks app restart lifecycle events', () => {
    const cleanup = registerAppRestartTracking()
    expect(isIntentionalAppRestartInProgress()).toBe(false)

    window.dispatchEvent(new Event(ORCA_APP_RESTART_STARTED_EVENT))
    expect(isIntentionalAppRestartInProgress()).toBe(true)

    window.dispatchEvent(new Event(ORCA_APP_RESTART_ABORTED_EVENT))
    expect(isIntentionalAppRestartInProgress()).toBe(false)

    cleanup()
  })

  it('ends restart progress when the shutdown checkpoint aborts preparation', () => {
    const cleanup = registerAppRestartTracking()

    window.dispatchEvent(new Event(ORCA_APP_RESTART_STARTED_EVENT))
    window.dispatchEvent(new Event(ORCA_RENDERER_SHUTDOWN_CHECKPOINT_ABORTED_EVENT))

    expect(isIntentionalAppRestartInProgress()).toBe(false)
    cleanup()
  })

  it('resets the restart flag during cleanup', () => {
    const cleanup = registerAppRestartTracking()

    window.dispatchEvent(new Event(ORCA_APP_RESTART_STARTED_EVENT))
    expect(isIntentionalAppRestartInProgress()).toBe(true)

    cleanup()
    expect(isIntentionalAppRestartInProgress()).toBe(false)
  })
})
