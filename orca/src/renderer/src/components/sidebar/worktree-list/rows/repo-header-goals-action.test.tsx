// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Repo } from '../../../../../../shared/repo-types'
import type { AutoEvolveGoalsIndexEntry } from '../../../../../../shared/auto-evolve-center-types'
import { TooltipProvider } from '@/components/ui/tooltip'
import { RepoHeaderGoalsAction } from './repo-header-project-actions'

const repo: Repo = {
  id: 'repo-1',
  path: '/tmp/repo-1',
  displayName: 'swarm-orca',
  badgeColor: '#000',
  addedAt: 0
}

function entry(overrides: Partial<AutoEvolveGoalsIndexEntry> = {}): AutoEvolveGoalsIndexEntry {
  return {
    repo: 'id:repo-1',
    goalsVersion: 3,
    goalCount: 2,
    deferredCount: 1,
    ...overrides
  }
}

function renderAction(
  goalsIndex: readonly AutoEvolveGoalsIndexEntry[],
  onOpen = vi.fn()
): ReturnType<typeof render> {
  return render(
    <TooltipProvider>
      <RepoHeaderGoalsAction
        repo={repo}
        label="swarm-orca"
        goalsIndex={goalsIndex}
        onOpen={onOpen}
      />
    </TooltipProvider>
  )
}

afterEach(cleanup)

describe('RepoHeaderGoalsAction', () => {
  it('renders nothing when the repo has no configured goals', () => {
    const { container, rerender } = renderAction([])
    expect(container).toBeEmptyDOMElement()
    rerender(
      <TooltipProvider>
        <RepoHeaderGoalsAction
          repo={repo}
          label="swarm-orca"
          goalsIndex={[entry({ goalCount: 0, goalsVersion: null })]}
          onOpen={vi.fn()}
        />
      </TooltipProvider>
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('opens the Auto Evolve goals view for the repo on click', () => {
    const onOpen = vi.fn()
    renderAction([entry()], onOpen)
    fireEvent.click(screen.getByRole('button', { name: /project goals for swarm-orca/i }))
    expect(onOpen).toHaveBeenCalledWith(repo)
  })
})
