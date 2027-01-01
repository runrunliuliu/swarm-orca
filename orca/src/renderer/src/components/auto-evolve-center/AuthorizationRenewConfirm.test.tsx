// @vitest-environment happy-dom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutoEvolveRun } from '../../../../shared/auto-evolve-center-types'
import { AuthorizationRenewBanner } from './AuthorizationRenewConfirm'

const NOW = Date.now()

function makeRun(maxStarts = 3): AutoEvolveRun {
  return {
    repo: 'id:repo-1',
    project: 'acme/orca',
    startsUsed: maxStarts,
    maxStarts,
    deadlineAt: NOW + 3_600_000,
    paused: false
  }
}

function renderBanner(onRenewAuthorization = vi.fn(async () => true)) {
  render(
    <AuthorizationRenewBanner
      run={makeRun()}
      kind="exhausted"
      pending={false}
      onRenewAuthorization={onRenewAuthorization}
    />
  )
  fireEvent.click(screen.getByRole('button', { name: 'Renew authorization' }))
  return { onRenewAuthorization, input: screen.getByLabelText('Max starts') }
}

afterEach(cleanup)

describe('AuthorizationRenewBanner maxStarts', () => {
  it('defaults to the previous limit and submits the edited value', async () => {
    const { onRenewAuthorization, input } = renderBanner()

    expect(input).toHaveValue('3')
    fireEvent.change(input, { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm renewal' }))

    await waitFor(() =>
      expect(onRenewAuthorization).toHaveBeenCalledWith('id:repo-1', {
        maxStarts: 4,
        durationHours: 12
      })
    )
  })

  it.each(['', '0', '-1', '6', '2.5'])('blocks invalid maxStarts %j', (value) => {
    const { onRenewAuthorization, input } = renderBanner()

    fireEvent.change(input, { target: { value } })

    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Enter a whole number from 1 to 5.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm renewal' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm renewal' }))
    expect(onRenewAuthorization).not.toHaveBeenCalled()
  })
})
