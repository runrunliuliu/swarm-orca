import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockDeliverLaunchPromptToAgentTab,
  mockPasteDraftToAgentPtyWhenReady,
  mockShowAutomationPromptNotSentToast,
  mockToastMessage,
  mockTrack,
  mockReportAgentPromptDeliveryFailure
} = vi.hoisted(() => ({
  mockDeliverLaunchPromptToAgentTab: vi.fn(),
  mockPasteDraftToAgentPtyWhenReady: vi.fn(),
  mockShowAutomationPromptNotSentToast: vi.fn(),
  mockToastMessage: vi.fn(),
  mockTrack: vi.fn(),
  mockReportAgentPromptDeliveryFailure: vi.fn()
}))

vi.mock('@/lib/agent-launch-prompt-delivery', () => ({
  deliverLaunchPromptToAgentTab: mockDeliverLaunchPromptToAgentTab
}))

vi.mock('@/lib/agent-paste-draft', () => ({
  pasteDraftToAgentPtyWhenReady: mockPasteDraftToAgentPtyWhenReady
}))

vi.mock('@/lib/agent-background-session-timeout-toast', () => ({
  showAutomationPromptNotSentToast: mockShowAutomationPromptNotSentToast
}))

vi.mock('@/lib/agent-prompt-delivery-failure', () => ({
  reportAgentPromptDeliveryFailure: mockReportAgentPromptDeliveryFailure
}))

vi.mock('sonner', () => ({ toast: { message: mockToastMessage } }))

vi.mock('@/lib/telemetry', () => ({
  track: mockTrack,
  tuiAgentToAgentKind: () => 'pi'
}))

import { deliverSubmittedLaunchPromptWhenReady } from './swarm-launch-prompt-delivery'

const args = {
  tabId: 'tab-1',
  ptyId: 'pty-1',
  agent: 'pi' as const,
  content: '以 Swarm Coordinator 模式开始工作'
}

describe('deliverSubmittedLaunchPromptWhenReady', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDeliverLaunchPromptToAgentTab.mockResolvedValue(true)
    mockPasteDraftToAgentPtyWhenReady.mockResolvedValue(true)
  })

  it('pastes and submits the brief through the launch-delivery helper', async () => {
    await expect(deliverSubmittedLaunchPromptWhenReady(args)).resolves.toBe('submitted')

    expect(mockDeliverLaunchPromptToAgentTab).toHaveBeenCalledWith({
      tabId: 'tab-1',
      agent: 'pi',
      content: args.content,
      submit: true,
      forcePaste: true,
      onTimeout: expect.any(Function)
    })
    // Why: a second paste would duplicate the brief if the first one landed.
    expect(mockPasteDraftToAgentPtyWhenReady).not.toHaveBeenCalled()
    expect(mockToastMessage).not.toHaveBeenCalled()
  })

  it('does not paste again when the paste landed but the Enter verdict was unverified', async () => {
    // Why: `false` without a readiness timeout means the text is already in the
    // input box; pasting it again would duplicate the brief.
    mockDeliverLaunchPromptToAgentTab.mockResolvedValue(false)

    await expect(deliverSubmittedLaunchPromptWhenReady(args)).resolves.toBe('draft')

    expect(mockPasteDraftToAgentPtyWhenReady).not.toHaveBeenCalled()
    expect(mockToastMessage).toHaveBeenCalledTimes(1)
    expect(mockToastMessage.mock.calls[0]?.[0]).toContain('press Enter')
    expect(mockTrack).toHaveBeenCalledWith('agent_error', {
      error_class: 'submit_not_verified',
      agent_kind: 'pi'
    })
  })

  it('reports a rejected write instead of letting the promise escape', async () => {
    // Why: #54's silent failure mode — the write RPC rejects, nothing observes it, and the
    // Coordinator brief disappears with no turn, no toast and no event.
    mockDeliverLaunchPromptToAgentTab.mockRejectedValue(new Error('pty write failed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(deliverSubmittedLaunchPromptWhenReady(args)).resolves.toBe('failed')

    expect(mockReportAgentPromptDeliveryFailure).toHaveBeenCalledWith('pi')
    // Why: the rejection is reported once, not re-toasted as a readiness verdict.
    expect(mockToastMessage).not.toHaveBeenCalled()
    expect(mockPasteDraftToAgentPtyWhenReady).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('keeps the brief as an unsubmitted draft when the readiness wait expires', async () => {
    mockDeliverLaunchPromptToAgentTab.mockImplementation(
      async (options: { onTimeout?: () => void }) => {
        options.onTimeout?.()
        return false
      }
    )

    await expect(deliverSubmittedLaunchPromptWhenReady(args)).resolves.toBe('draft')

    expect(mockPasteDraftToAgentPtyWhenReady).toHaveBeenCalledWith({
      tabId: 'tab-1',
      ptyId: 'pty-1',
      agent: 'pi',
      content: args.content,
      forcePaste: true,
      submit: false,
      onTimeout: expect.any(Function)
    })
    expect(mockToastMessage).toHaveBeenCalledTimes(1)
    expect(mockToastMessage.mock.calls[0]?.[0]).toContain('unsent')
    expect(mockTrack).toHaveBeenCalledWith('agent_error', {
      error_class: 'paste_readiness_timeout',
      agent_kind: 'pi'
    })
  })

  it('falls back to the not-sent notice when even the draft paste times out', async () => {
    mockDeliverLaunchPromptToAgentTab.mockImplementation(
      async (options: { onTimeout?: () => void }) => {
        options.onTimeout?.()
        return false
      }
    )
    mockPasteDraftToAgentPtyWhenReady.mockImplementation(
      async (options: { onTimeout?: () => void }) => {
        options.onTimeout?.()
        return false
      }
    )

    await expect(deliverSubmittedLaunchPromptWhenReady(args)).resolves.toBe('failed')

    expect(mockShowAutomationPromptNotSentToast).toHaveBeenCalledWith('pi')
    // Why: one notice, not two — the helper only toasts when the text actually stayed.
    expect(mockToastMessage).not.toHaveBeenCalled()
  })
})
