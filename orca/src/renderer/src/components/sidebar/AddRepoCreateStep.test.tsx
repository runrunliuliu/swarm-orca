import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { Dialog } from '@/components/ui/dialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { CreateStep } from './AddRepoCreateStep'
import type { GitAvailability } from './create-project-defaults'

function renderCreateStep({
  createName = '',
  gitAvailability = 'available',
  createParent = '/Users/alice/orca/projects',
  parentDefaultPending = false,
  showForgeTarget = false,
  forgeEnabled = false,
  createTarget = 'local' as const,
  forgeAccount = null
}: {
  createName?: string
  gitAvailability?: GitAvailability
  createParent?: string
  parentDefaultPending?: boolean
  showForgeTarget?: boolean
  forgeEnabled?: boolean
  createTarget?: 'local' | 'forge'
  forgeAccount?: string | null
} = {}): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <Dialog open>
        <CreateStep
          createName={createName}
          createParent={createParent}
          createError={null}
          isCreating={false}
          defaultParent="/Users/alice/orca/projects"
          gitAvailability={gitAvailability}
          runtimeParentStatus="idle"
          parentDefaultPending={parentDefaultPending}
          showForgeTarget={showForgeTarget}
          forgeEnabled={forgeEnabled}
          createTarget={createTarget}
          forgeAccount={forgeAccount}
          createOwner=""
          createPrivate={false}
          createAutoInit
          onNameChange={vi.fn()}
          onParentChange={vi.fn()}
          onPickParent={vi.fn()}
          onCreate={vi.fn()}
          onCreateTargetChange={vi.fn()}
          onCreateOwnerChange={vi.fn()}
          onCreatePrivateChange={vi.fn()}
          onCreateAutoInitChange={vi.fn()}
          onOpenIntegrationsSettings={vi.fn()}
        />
      </Dialog>
    </TooltipProvider>
  )
}

describe('CreateStep', () => {
  it('renders the name-first create UI with advanced controls collapsed', () => {
    const html = renderCreateStep()

    expect(html).toContain('Create a new project')
    expect(html).toContain('Name')
    expect(html).toContain('Git repository in ~/orca/projects')
    // The summary card itself is the collapsed disclosure for the uncommon settings.
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('Project kind')
    expect(html).not.toContain('Location</span>')
    expect(html).not.toContain('aria-label="Browse host filesystem"')
  })

  it('shows the Git-required explanation in the collapsed summary', () => {
    const html = renderCreateStep({
      createName: 'demo-project',
      gitAvailability: 'unavailable'
    })

    expect(html).toContain('Git repository in ~/orca/projects')
    expect(html).toContain('Git is required to create a project.')
    expect(html).toContain('disabled=""')
  })

  it('disables create while an auto-filled parent belongs to a previous target', () => {
    const html = renderCreateStep({
      createName: 'demo-project',
      parentDefaultPending: true
    })

    expect(html).toContain('disabled=""')
  })

  describe.each([
    { forgeEnabled: true, label: 'configured' },
    { forgeEnabled: false, label: 'not configured' }
  ])('forge target ($label)', ({ forgeEnabled }) => {
    it('reflects the provider configuration in the target selector', () => {
      const html = renderCreateStep({ showForgeTarget: true, forgeEnabled, createTarget: 'local' })

      expect(html).toContain('Local')
      expect(html).toContain('Forgejo / Gitea')
      if (forgeEnabled) {
        expect(html).not.toContain('Settings → Integrations')
      } else {
        expect(html).toContain('Settings → Integrations')
      }
    })
  })

  it('shows owner/private/auto-init only when the forge target is selected and configured', () => {
    const forgeHtml = renderCreateStep({
      showForgeTarget: true,
      forgeEnabled: true,
      createTarget: 'forge',
      forgeAccount: 'alice'
    })
    expect(forgeHtml).toContain('Owner')
    expect(forgeHtml).toContain('Private repository')
    expect(forgeHtml).toContain('Initialize with a README')

    const unconfiguredHtml = renderCreateStep({
      showForgeTarget: true,
      forgeEnabled: false,
      createTarget: 'forge'
    })
    expect(unconfiguredHtml).not.toContain('Private repository')
  })
})
