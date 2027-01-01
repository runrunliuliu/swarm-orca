// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotContextAction } from '../../../../shared/bot-context'
import { BotMemoryDrawer } from './BotMemoryDrawer'

const paste = vi.hoisted(() => vi.fn())
vi.mock('./use-bot-memory', () => ({ botTerminal: () => ({}) }))
vi.mock('../terminal-pane/terminal-bracketed-paste', () => ({ pasteTerminalText: paste }))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
let changed: () => void
let disk: string
const request = vi.fn(async (_id: string, action: BotContextAction) => {
  const current = { taskId: 'one', title: 'Example' }
  switch (action.kind) {
    case 'read-doc':
      return { current, doc: { docKind: action.docKind, content: disk, revision: disk } }
    case 'write-doc': {
      const doc = { docKind: action.docKind, content: disk, revision: disk }
      if (action.expectedRevision !== disk) {
        return { current, docConflict: doc }
      }
      disk = action.content
      return { current, doc: { ...doc, content: disk, revision: disk } }
    }
    case 'list-snapshots':
      return action.snapshotId
        ? { current, snapshot: { snapshotId: '1', goal: 'old', context: 'old' } }
        : { current, snapshots: [{ snapshotId: '1', createdAt: 1, bytes: 42 }] }
    case 'restore-snapshot':
      disk = 'old'
  }
  return { current }
})
beforeEach(async () => {
  disk = 'initial'
  request.mockClear()
  Reflect.set(window, 'api', {
    app: {
      botContext: request,
      onBotContextChanged: (cb: (event: { tabId: string }) => void) => {
        changed = () => cb({ tabId: 't' })
      }
    }
  })
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root.render(<BotMemoryDrawer tabId="t" open onCreate={vi.fn()} />))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  Reflect.deleteProperty(window, 'api')
})
function field() {
  return host.querySelector('textarea')!
}
function edit(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      field(),
      text
    )
    field().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function click(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(label)
  )!
  await act(async () => {
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    button.click()
  })
}

it('refreshes clean files while preserving a draft through broadcast and CAS conflicts', async () => {
  disk = 'agent'
  await act(async () => changed())
  expect(field().value).toBe('agent')
  edit('draft')
  disk = 'race'
  await click('Save')
  expect(request).toHaveBeenCalledWith('t', {
    kind: 'write-doc',
    docKind: 'goal',
    content: 'draft',
    expectedRevision: 'agent'
  })
  expect(host.querySelector('[role=alert]')?.textContent).toContain('race')
  disk = 'newest'
  await act(async () => changed())
  expect(field().value).toBe('draft')
  expect(host.querySelectorAll('textarea')[1].value).toBe('newest')
  await click('Load latest')
  expect(field().value).toBe('newest')
})
it('compares disk to snapshot and refreshes both history and task after confirmation', async () => {
  await click('History')
  await click('42 B')
  expect(host.querySelector('pre')?.textContent).toContain('- initial\n+ old')
  await click('Restore this')
  expect(disk).toBe('initial')
  request.mockClear()
  await click('Confirm restore')
  expect(request).toHaveBeenCalledWith('t', { kind: 'list-snapshots' })
  await click('Task')
  expect(field().value).toBe('old')
})
it('saves global preferences and pastes a draft without submitting it', async () => {
  await click('Profile')
  edit('short answers')
  await click('Save')
  expect(disk).toBe('short answers')
  await click('Draft preferences')
  expect(paste).toHaveBeenCalledWith({}, expect.stringMatching(/^[^\r\n]+confirmation[^\r\n]+$/))
})
