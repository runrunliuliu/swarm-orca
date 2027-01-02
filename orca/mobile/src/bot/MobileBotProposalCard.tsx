import { useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import type { BotProposal } from '../../../src/shared/native-chat-bot-proposal'
import { colors, radii, spacing } from '../theme/mobile-theme'

function proposalTitle(proposal: BotProposal): string {
  switch (proposal.kind) {
    case 'save-task':
      return `Save task “${proposal.title}”`
    case 'new-tab':
      return 'Open a new BOT tab'
    case 'dispatch-worktree':
      return `Dispatch worktree in ${proposal.repo}`
  }
}

function proposalDetail(proposal: BotProposal): string | null {
  switch (proposal.kind) {
    case 'save-task':
      return proposal.goal ?? null
    case 'new-tab':
      return proposal.topic ?? proposal.boundTask ?? null
    case 'dispatch-worktree':
      return [proposal.issue, proposal.branch].filter(Boolean).join(' · ') || null
  }
}

/** Inline card for a `bot-proposal` fence in a BOT chat message. The fence is
 *  the whole protocol (see src/shared/native-chat-bot-proposal.ts); confirming
 *  executes on the host through `bot.proposal.confirm`. */
export function MobileBotProposalCard(props: {
  proposal: BotProposal
  onConfirm: (proposal: BotProposal) => Promise<void>
}) {
  const [state, setState] = useState<'idle' | 'confirming' | 'confirmed' | 'failed'>('idle')
  const [error, setError] = useState<string | null>(null)
  const detail = proposalDetail(props.proposal)

  async function confirm(): Promise<void> {
    if (state === 'confirming' || state === 'confirmed') {
      return
    }
    setState('confirming')
    setError(null)
    try {
      await props.onConfirm(props.proposal)
      setState('confirmed')
    } catch (cause) {
      setState('failed')
      setError(cause instanceof Error ? cause.message : 'Confirm failed')
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{proposalTitle(props.proposal)}</Text>
      {detail ? (
        <Text style={styles.detail} numberOfLines={3}>
          {detail}
        </Text>
      ) : null}
      {state === 'confirmed' ? (
        <Text style={styles.confirmed}>Done</Text>
      ) : (
        <Pressable
          accessibilityRole="button"
          disabled={state === 'confirming'}
          style={({ pressed }) => [
            styles.confirmButton,
            (pressed || state === 'confirming') && styles.confirmButtonPressed
          ]}
          onPress={() => void confirm()}
        >
          {state === 'confirming' ? (
            <ActivityIndicator size="small" color={colors.onAccent} />
          ) : (
            <Text style={styles.confirmLabel}>Confirm</Text>
          )}
        </Pressable>
      )}
      {state === 'failed' && error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    marginTop: spacing.sm,
    backgroundColor: colors.bgRaised,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.card,
    padding: spacing.md,
    gap: spacing.xs
  },
  title: { fontSize: 13, fontWeight: '600', color: colors.textPrimary },
  detail: { fontSize: 12, color: colors.textSecondary },
  confirmButton: {
    alignSelf: 'flex-start',
    marginTop: spacing.xs,
    backgroundColor: colors.accentBlue,
    borderRadius: radii.button,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    minWidth: 72,
    alignItems: 'center'
  },
  confirmButtonPressed: { opacity: 0.8 },
  confirmLabel: { fontSize: 12, fontWeight: '600', color: colors.onAccent },
  confirmed: { fontSize: 12, color: colors.statusGreen, marginTop: spacing.xs },
  error: { fontSize: 12, color: colors.statusRed, marginTop: spacing.xs }
})
