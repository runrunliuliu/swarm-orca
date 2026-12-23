// @vitest-environment happy-dom

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type React from 'react'

import { useTaskWorkbenchDeliverConfirmFit } from './use-task-workbench-deliver-confirm-fit'

/**
 * Issue #408: the hosts right-align the fixed panel to the trigger's right
 * edge (`right: innerWidth - rect.right`), which pushes the panel's left edge
 * off screen when that edge sits closer than the panel is wide — the portrait /
 * narrow-window case. The hook must pull `right`/`left` back inside the
 * viewport margin on open and on every resize, and leave a fitting placement
 * untouched.
 */

const PANEL_WIDTH = 440
const PANEL_HEIGHT = 380

function panelElement(): HTMLDivElement {
  const element = document.createElement('div')
  Object.defineProperty(element, 'offsetWidth', {
    configurable: true,
    value: PANEL_WIDTH
  })
  Object.defineProperty(element, 'offsetHeight', {
    configurable: true,
    value: PANEL_HEIGHT
  })
  return element
}

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
}

function renderFit(style: React.CSSProperties) {
  const panelRef: React.RefObject<HTMLDivElement | null> = { current: panelElement() }
  return renderHook(() => useTaskWorkbenchDeliverConfirmFit(panelRef, style))
}

describe('useTaskWorkbenchDeliverConfirmFit — horizontal clamp', () => {
  it('pulls a right-anchored panel back when the anchor is narrower than the panel', () => {
    // Portrait window: the trigger's right edge is 200px in, so the host's
    // `right` is 300 and the 440px panel would start at -240.
    setViewport(500, 800)
    const { result } = renderFit({ position: 'fixed', top: 40, right: 300 })

    // right = innerWidth - panelWidth - margin = 500 - 440 - 8 = 52, which puts
    // the panel's left edge exactly at the 8px margin.
    expect(result.current).toEqual({ right: 52 })
  })

  it('leaves a fitting right-anchored placement alone on a wide viewport', () => {
    setViewport(1280, 800)
    const { result } = renderFit({ position: 'fixed', top: 40, right: 100 })

    expect(result.current).toBeUndefined()
  })

  it('clamps a left-anchored panel on both edges', () => {
    setViewport(500, 800)
    // Left of the margin.
    const leftLow = renderFit({ position: 'fixed', top: 40, left: 4 })
    expect(leftLow.result.current).toEqual({ left: 8 })
    leftLow.unmount()

    // Right of where a 440px panel still fits: maxLeft = 500 - 440 - 8 = 52.
    const leftHigh = renderFit({ position: 'fixed', top: 40, left: 300 })
    expect(leftHigh.result.current).toEqual({ left: 52 })
  })

  it('re-clamps on window resize and releases the override when the panel fits again', () => {
    setViewport(1280, 800)
    const { result } = renderFit({ position: 'fixed', top: 40, right: 100 })
    expect(result.current).toBeUndefined()

    act(() => {
      setViewport(500, 800)
      window.dispatchEvent(new Event('resize'))
    })
    // right = 500 - 440 - 8 = 52.
    expect(result.current).toEqual({ right: 52 })

    act(() => {
      setViewport(1280, 800)
      window.dispatchEvent(new Event('resize'))
    })
    expect(result.current).toBeUndefined()
  })

  it('still pulls the panel up when its bottom would leave the viewport', () => {
    setViewport(1280, 800)
    const { result } = renderFit({ position: 'fixed', top: 500, right: 100 })

    // 500 + 380 overflows the 792px usable height by 88, so top becomes
    // max(8, 500 - 88) = 412.
    expect(result.current).toEqual({ top: 412 })
  })
})
