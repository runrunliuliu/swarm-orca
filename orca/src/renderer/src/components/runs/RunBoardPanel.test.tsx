// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { RunBoardPanel, type BoardInspectCall } from './RunBoardPanel'
import type { BoardInspectWire } from '@/lib/runs-wire-types'

function page(overrides: Partial<BoardInspectWire> = {}): BoardInspectWire {
  return {
    counts: {
      postCount: 1,
      bodyBytesTotal: 10,
      accessCount: 2,
      accessBytesTotal: 20,
      revision: 3,
      closedAt: null
    },
    page: {
      posts: [
        {
          postId: 'post-1',
          runId: 'run-1',
          seq: 1,
          authorDispatchId: 'dispatch-1',
          authorTerminalId: 'term-1',
          title: 'Parsing is O(n^2)',
          tags: ['perf'],
          bodyBytes: 10,
          createdAt: '2026-01-01T00:00:00Z'
        }
      ],
      nextSince: 1,
      hasMore: false,
      highWater: 1
    },
    ...overrides
  }
}

async function renderBoard(
  callInspect: BoardInspectCall,
  subscribeToRevision?: (runId: string, listener: () => void) => () => void
): Promise<HTMLDivElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    createRoot(container).render(
      <TooltipProvider>
        <RunBoardPanel
          runId="run-1"
          callInspect={callInspect}
          subscribeToRevision={subscribeToRevision}
        />
      </TooltipProvider>
    )
  })
  return container
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('RunBoardPanel', () => {
  it('lists metadata only, then renders one opened body as untrusted markdown', async () => {
    const callInspect = vi.fn<BoardInspectCall>(async (args) => {
      if (args.post) {
        return page({
          post: {
            ...page().page.posts[0]!,
            body: '# Finding\n\nUse a stack.\n\n<img src="https://tracker.example/x.png" alt="beacon">'
          }
        })
      }
      return page()
    })
    const container = await renderBoard(callInspect)
    expect(container.textContent).toContain('Parsing is O(n^2)')
    // Metadata page first: the body is not fetched until the post is opened.
    expect(callInspect.mock.calls.every(([args]) => args.post === undefined)).toBe(true)

    const row = container.querySelector('ul[data-run-board-posts] button') as HTMLButtonElement
    await act(async () => {
      row.click()
    })
    expect(container.textContent).toContain('Use a stack.')
    // A remote image is never turned into a request: it becomes a labelled placeholder.
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[data-board-remote-image="not-loaded"]')).not.toBeNull()
    expect(container.textContent).toContain('tracker.example')
  })

  it('says a disabled Board is not an empty Board and keeps it neutral', async () => {
    const container = await renderBoard(async () => {
      throw Object.assign(new Error('no board'), { code: 'board_disabled' })
    })
    expect(container.textContent).toContain('no shared Board')
    expect(container.textContent).not.toContain('No posts yet')
    expect(container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')).toBe(
      'disabled'
    )
    // Configuration is not a destructive failure: no error notice, no zero counters.
    expect(container.querySelector('[data-run-board-failure]')).toBeNull()
    expect(container.querySelector('[data-run-board-cell="posts"] dd')?.textContent).toBe('—')
  })

  it('keeps a quota refusal distinct from an empty page', async () => {
    const container = await renderBoard(async () => {
      throw Object.assign(new Error('quota'), { code: 'board_quota_exceeded' })
    })
    expect(container.textContent).toContain('access budget is exhausted')
    expect(container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')).toBe(
      'failed'
    )
    expect(container.textContent).not.toContain('No posts yet')
  })

  it('reports an unsupported capability as unavailable, not as OFF', async () => {
    const container = await renderBoard(async () => {
      throw Object.assign(new Error('no capability'), { code: 'method_not_found' })
    })
    expect(container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')).toBe(
      'unsupported'
    )
    expect(container.textContent).toContain('Board capability unavailable')
    expect(container.textContent).not.toContain('Shared Board is off')
  })

  it('loads the Worker audit only on demand and says it creates no row', async () => {
    const callInspect = vi.fn<BoardInspectCall>(async (args) => {
      if (args.accessCursor !== undefined) {
        return page({
          accesses: {
            accesses: [
              {
                accessId: 'access-1',
                runId: 'run-1',
                seq: 1,
                readerDispatchId: 'dispatch-2',
                readerTerminalId: 'term-2',
                operation: 'read',
                returnedIds: ['post-1'],
                responseBytes: 120,
                createdAt: '2026-01-01T00:01:00Z'
              }
            ],
            nextCursor: 1,
            hasMore: false
          }
        })
      }
      return page()
    })
    const container = await renderBoard(callInspect)
    expect(callInspect.mock.calls.some(([args]) => args.accessCursor !== undefined)).toBe(false)

    const auditButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Worker access audit'
    ) as HTMLButtonElement
    await act(async () => {
      auditButton.click()
    })
    expect(container.querySelector('[data-run-board-audit]')?.textContent).toContain(
      'never creates one of these rows'
    )
    expect(container.textContent).toContain('dispatch-2')
    expect(container.querySelector('[data-run-board-audit]')?.textContent).toContain('120 B')
    // The operation is labelled for what it did, not folded into one access count.
    const audit = container.querySelector('[data-run-board-audit]') as HTMLElement
    expect(audit.querySelector('[data-board-access-operation="read"]')?.textContent).toContain(
      'read · body'
    )
    expect(audit.querySelector('[data-run-board-audit-coverage]')?.textContent).toContain(
      '1 of 2 recorded operations'
    )
  })

  it('labels a metadata list separately from a body read', async () => {
    const callInspect = vi.fn<BoardInspectCall>(async (args) => {
      if (args.accessCursor !== undefined) {
        return page({
          accesses: {
            accesses: [
              {
                accessId: 'access-1',
                runId: 'run-1',
                seq: 1,
                readerDispatchId: 'dispatch-2',
                readerTerminalId: 'term-2',
                operation: 'list',
                returnedIds: ['post-1'],
                responseBytes: 80,
                createdAt: '2026-01-01T00:01:00Z'
              },
              {
                accessId: 'access-2',
                runId: 'run-1',
                seq: 2,
                readerDispatchId: 'dispatch-3',
                readerTerminalId: 'term-3',
                operation: 'read',
                returnedIds: ['post-1'],
                responseBytes: 120,
                createdAt: '2026-01-01T00:02:00Z'
              }
            ],
            nextCursor: 2,
            hasMore: false
          }
        })
      }
      return page()
    })
    const container = await renderBoard(callInspect)
    const auditButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Worker access audit'
    ) as HTMLButtonElement
    await act(async () => {
      auditButton.click()
    })
    const audit = container.querySelector('[data-run-board-audit]') as HTMLElement
    expect(audit.querySelectorAll('[data-board-access-operation="list"]')).toHaveLength(1)
    expect(audit.querySelectorAll('[data-board-access-operation="read"]')).toHaveLength(1)
    expect(audit.textContent).toContain('All 2 recorded operations.')
    expect(audit.textContent).toContain('Not a unique-reader count')
  })

  it('re-reads the projection when a revision hint names this Run', async () => {
    let listener: (() => void) | null = null
    const callInspect = vi.fn<BoardInspectCall>(async () => page())
    const container = await renderBoard(callInspect, (runId, notify) => {
      if (runId === 'run-1') {
        listener = notify
      }
      return () => {}
    })
    const readsBefore = callInspect.mock.calls.length
    await act(async () => {
      listener?.()
    })
    expect(callInspect.mock.calls.length).toBeGreaterThan(readsBefore)
    expect(container.textContent).toContain('Parsing is O(n^2)')
  })

  it('keeps the counters unknown until the host answers, then shows its own numbers', async () => {
    let release: ((value: BoardInspectWire) => void) | null = null
    const container = await renderBoard(
      () =>
        new Promise<BoardInspectWire>((resolve) => {
          release = resolve
        })
    )
    const cell = (key: string): string | null | undefined =>
      container.querySelector(`[data-run-board-cell="${key}"] dd`)?.textContent
    expect(container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')).toBe(
      'loading'
    )
    expect([cell('posts'), cell('accesses'), cell('revision'), cell('observed')]).toEqual([
      '—',
      '—',
      '—',
      '—'
    ])
    await act(async () => {
      release?.(page())
    })
    expect(cell('posts')).toBe('1')
    expect(cell('accesses')).toBe('2')
    expect(cell('revision')).toBe('3')
    expect(cell('observed')).not.toBe('—')
    expect(container.querySelector('[data-run-board-cell="accesses"]')?.textContent).toContain(
      'list + read operations'
    )
  })

  it('keeps the same Run’s last reply and its observation time after a failed refresh', async () => {
    let calls = 0
    const callInspect = vi.fn<BoardInspectCall>(async () => {
      calls += 1
      if (calls === 1) {
        return page()
      }
      throw new Error('connection timeout')
    })
    const container = await renderBoard(callInspect)
    const observedBefore = container.querySelector('[data-run-board-cell="observed"] dd')?.textContent
    expect(observedBefore).not.toBe('—')

    const reload = container.querySelector('[data-run-board-reload]') as HTMLButtonElement
    await act(async () => {
      reload.click()
    })
    expect(container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')).toBe(
      'stale'
    )
    // Nothing is zeroed and the observation time is the original successful one.
    expect(container.querySelector('[data-run-board-cell="posts"] dd')?.textContent).toBe('1')
    expect(container.querySelector('[data-run-board-cell="observed"] dd')?.textContent).toBe(
      observedBefore
    )
    expect(container.textContent).toContain('Parsing is O(n^2)')
    expect(container.querySelector('[data-run-board-stale-notice]')?.textContent).toContain(
      'it may be stale'
    )
    expect(container.textContent).not.toContain('No posts yet')
  })

  it('hides a retained reply when access is denied, without calling it OFF', async () => {
    let calls = 0
    const callInspect = vi.fn<BoardInspectCall>(async () => {
      calls += 1
      if (calls === 1) {
        return page()
      }
      throw Object.assign(new Error('denied'), { code: 'forbidden' })
    })
    const container = await renderBoard(callInspect)
    expect(container.textContent).toContain('Parsing is O(n^2)')

    const reload = container.querySelector('[data-run-board-reload]') as HTMLButtonElement
    await act(async () => {
      reload.click()
    })
    expect(container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')).toBe(
      'denied'
    )
    expect(container.textContent).not.toContain('Parsing is O(n^2)')
    expect(container.querySelector('[data-run-board-cell="posts"] dd')?.textContent).toBe('—')
    expect(container.textContent).toContain('Cannot inspect this Board')
    expect(container.textContent).not.toContain('No posts yet')
  })

  it('does not present a filtered empty page as an empty Board', async () => {
    const container = await renderBoard(async () => page({ page: { ...page().page, posts: [] } }))
    const filter = container.querySelector(
      'input[aria-label="Filter by tag"]'
    ) as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(filter, 'missing-tag')
      filter.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('[data-run-board-empty]')?.textContent).toContain(
      'No posts match this filter'
    )
    expect(container.textContent).not.toContain('No posts yet')
  })

  it('drops a reply that belonged to the previous Run', async () => {
    let releaseFirst: ((value: BoardInspectWire) => void) | null = null
    const second = page({
      counts: { ...page().counts, postCount: 1, revision: 9 },
      page: {
        posts: [
          {
            ...page().page.posts[0]!,
            postId: 'post-2',
            seq: 1,
            title: 'Second Run only'
          }
        ],
        nextSince: 1,
        hasMore: false,
        highWater: 1
      }
    })
    const callInspect = vi.fn<BoardInspectCall>(async (args) => {
      if (args.run === 'run-1') {
        return new Promise<BoardInspectWire>((resolve) => {
          releaseFirst = resolve
        })
      }
      return second
    })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const render = async (runId: string): Promise<void> => {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <RunBoardPanel runId={runId} callInspect={callInspect} />
          </TooltipProvider>
        )
      })
    }
    await render('run-1')
    await render('run-2')
    expect(host.textContent).toContain('Second Run only')
    await act(async () => {
      releaseFirst?.(page())
    })
    expect(host.textContent).toContain('Second Run only')
    expect(host.textContent).not.toContain('Parsing is O(n^2)')
    act(() => {
      root.unmount()
    })
  })

  it('hides the loaded Board when a body read is refused', async () => {
    const container = await renderBoard(async (args) => {
      if (args.post) {
        throw Object.assign(new Error('denied'), { code: 'forbidden' })
      }
      return page()
    })
    expect(container.textContent).toContain('Parsing is O(n^2)')

    const row = container.querySelector('ul[data-run-board-posts] button') as HTMLButtonElement
    await act(async () => {
      row.click()
    })
    const state = container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')
    expect(state).toBe('denied')
    // The metadata that was already served is hidden too, not just the body that was refused.
    expect(container.textContent).not.toContain('Parsing is O(n^2)')
    expect(container.querySelector('[data-run-board-cell="posts"] dd')?.textContent).toBe('—')
    const audit = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Worker access audit'
    ) as HTMLButtonElement
    expect(audit.disabled).toBe(true)
  })

  it('hides the loaded audit when the audit page is refused', async () => {
    let auditCalls = 0
    const container = await renderBoard(async (args) => {
      if (args.accessCursor !== undefined) {
        auditCalls += 1
        if (auditCalls === 1) {
          return page({
            accesses: {
              accesses: [
                {
                  accessId: 'access-1',
                  runId: 'run-1',
                  seq: 1,
                  readerDispatchId: 'dispatch-2',
                  readerTerminalId: 'term-2',
                  operation: 'read',
                  returnedIds: ['post-1'],
                  responseBytes: 120,
                  createdAt: '2026-01-01T00:01:00Z'
                }
              ],
              nextCursor: 1,
              hasMore: false
            }
          })
        }
        throw Object.assign(new Error('observer required'), { code: 'board_observer_required' })
      }
      return page()
    })
    const auditButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Worker access audit'
    ) as HTMLButtonElement
    await act(async () => {
      auditButton.click()
    })
    expect(container.textContent).toContain('dispatch-2')

    const reloadAudit = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Reload audit'
    ) as HTMLButtonElement
    await act(async () => {
      reloadAudit.click()
    })
    const state = container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')
    expect(state).toBe('denied')
    // Neither the audit rows nor the posts that were loaded earlier stay on screen.
    expect(container.querySelector('[data-run-board-audit]')).toBeNull()
    expect(container.textContent).not.toContain('dispatch-2')
    expect(container.textContent).not.toContain('Parsing is O(n^2)')
  })

  it('does not revive hidden content when an older reply lands after a refusal', async () => {
    const pending: ((value: BoardInspectWire) => void)[] = []
    const container = await renderBoard(async (args) => {
      if (args.post) {
        throw Object.assign(new Error('denied'), { code: 'forbidden' })
      }
      if (args.limit !== undefined && args.cursor === undefined) {
        return new Promise<BoardInspectWire>((resolve) => {
          pending.push(resolve)
        })
      }
      return page()
    })
    await act(async () => {
      pending.shift()?.(page())
    })
    expect(container.textContent).toContain('Parsing is O(n^2)')

    const reload = container.querySelector('[data-run-board-reload]') as HTMLButtonElement
    await act(async () => {
      reload.click()
    })
    const inFlight = pending.shift()
    expect(inFlight).toBeTypeOf('function')

    const row = container.querySelector('ul[data-run-board-posts] button') as HTMLButtonElement
    await act(async () => {
      row.click()
    })
    expect(
      container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')
    ).toBe('denied')

    await act(async () => {
      inFlight?.(page())
    })
    expect(
      container.querySelector('[data-run-board-state]')?.getAttribute('data-run-board-state')
    ).toBe('denied')
    expect(container.textContent).not.toContain('Parsing is O(n^2)')
    expect(container.querySelector('[data-run-board-cell="posts"] dd')?.textContent).toBe('—')
  })

  it('clears a superseded audit request instead of leaving its buttons loading', async () => {
    const auditRequests: ((value: BoardInspectWire) => void)[] = []
    const container = await renderBoard(async (args) => {
      if (args.accessCursor !== undefined) {
        return new Promise<BoardInspectWire>((resolve) => {
          auditRequests.push(resolve)
        })
      }
      return page()
    })
    const auditButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Worker access audit'
    ) as HTMLButtonElement
    await act(async () => {
      auditButton.click()
    })
    expect(auditRequests).toHaveLength(1)

    // A refresh supersedes the pending audit page and must re-read it for the new reply.
    const reload = container.querySelector('[data-run-board-reload]') as HTMLButtonElement
    await act(async () => {
      reload.click()
    })
    expect(auditRequests).toHaveLength(2)

    const auditPage = (reader: string): BoardInspectWire =>
      page({
        accesses: {
          accesses: [
            {
              accessId: `access-${reader}`,
              runId: 'run-1',
              seq: 1,
              readerDispatchId: reader,
              readerTerminalId: 'term-x',
              operation: 'list',
              returnedIds: ['post-1'],
              responseBytes: 80,
              createdAt: '2026-01-01T00:01:00Z'
            }
          ],
          nextCursor: 1,
          hasMore: false
        }
      })
    await act(async () => {
      auditRequests[1]?.(auditPage('dispatch-current'))
    })
    expect(container.textContent).toContain('dispatch-current')
    // The superseded page must not be applied on top of the newer one.
    await act(async () => {
      auditRequests[0]?.(auditPage('dispatch-superseded'))
    })
    expect(container.textContent).toContain('dispatch-current')
    expect(container.textContent).not.toContain('dispatch-superseded')

    const reloadAudit = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Reload audit'
    ) as HTMLButtonElement
    expect(reloadAudit.disabled).toBe(false)
  })

  it('clears a superseded load-more request instead of leaving its button loading', async () => {
    const pendingMore: ((value: BoardInspectWire) => void)[] = []
    const container = await renderBoard(async (args) => {
      if (args.cursor !== undefined) {
        return new Promise<BoardInspectWire>((resolve) => {
          pendingMore.push(resolve)
        })
      }
      // Every first page still has a next page, so the button under test keeps existing.
      return page({ page: { ...page().page, hasMore: true } })
    })
    const more = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Load more posts'
    ) as HTMLButtonElement
    await act(async () => {
      more.click()
    })
    expect(pendingMore).toHaveLength(1)
    expect(more.disabled).toBe(true)

    const reload = container.querySelector('[data-run-board-reload]') as HTMLButtonElement
    await act(async () => {
      reload.click()
    })
    // The superseded page is dropped, so the first page's own state is what remains...
    await act(async () => {
      pendingMore[0]?.(page())
    })
    expect(container.querySelectorAll('ul[data-run-board-posts] li')).toHaveLength(1)
    // ...and its skipped `finally` must not leave either control disabled.
    const moreAfter = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Load more posts'
    ) as HTMLButtonElement
    expect(moreAfter.disabled).toBe(false)
    expect(reload.disabled).toBe(false)
  })
})
