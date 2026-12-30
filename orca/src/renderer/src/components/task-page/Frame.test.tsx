// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { TaskPageComposerActionsModel } from '../use-task-page-composer-actions'
import { TaskPageFrame } from './Frame'

vi.mock('./ListChrome', () => ({
  TaskPageListChrome: ({ tabs }: { tabs: React.ReactNode }) => <>{tabs}</>
}))
vi.mock('./TaskListView', () => ({ TaskListView: () => <div>aggregate</div> }))
vi.mock('./Content', () => ({ TaskPageContent: () => <div>provider</div> }))

afterEach(cleanup)

it('switches task lists without mounting the Auto Evolve controls', () => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Mocked children only need the frame selection fields.
  const model = { taskSource: 'github', githubMode: 'items' } as TaskPageComposerActionsModel
  render(<TaskPageFrame model={model} />)
  expect(screen.getByText('aggregate')).toBeTruthy()
  expect(screen.queryByText(/Auto Evolve/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Provider list' }))
  expect(screen.getByText('provider')).toBeTruthy()
})
