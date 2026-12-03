// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
      <RunBoardPanel
        runId="run-1"
        callInspect={callInspect}
        subscribeToRevision={subscribeToRevision}
      />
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

  it('says a disabled Board is not an empty Board', async () => {
    const container = await renderBoard(async () => {
      throw Object.assign(new Error('no board'), { code: 'board_disabled' })
    })
    expect(container.textContent).toContain('no shared Board')
    expect(container.textContent).not.toContain('No posts yet')
  })

  it('keeps a quota refusal distinct from an empty page', async () => {
    const container = await renderBoard(async () => {
      throw Object.assign(new Error('quota'), { code: 'board_quota_exceeded' })
    })
    expect(container.textContent).toContain('access budget is exhausted')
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

  it('shows the Board counters and observed time from the host, never a local zero', async () => {
    const container = await renderBoard(async () => page())
    expect(container.textContent).toContain('1 posts · 2 accesses · revision 3')
  })
})
