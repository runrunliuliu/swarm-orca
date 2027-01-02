import { Bot, ChevronRight } from 'lucide-react-native'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { BotAgentsReply, BotStatusReply, BotStatusTab } from './bot-reply-schema'
import { colors, radii, spacing } from '../theme/mobile-theme'

export type MobileHomeBotData = {
  status: BotStatusReply | null
  agents: BotAgentsReply | null
}

function botCardState(tabs: readonly BotStatusTab[]): 'running' | 'unread' | 'idle' {
  if (tabs.some((tab) => tab.state === 'working')) {
    return 'running'
  }
  if (tabs.some((tab) => tab.state === 'done' || tab.state === 'blocked')) {
    return 'unread'
  }
  return 'idle'
}

function botSubtitle(data: MobileHomeBotData): string {
  const tabs = data.status?.tabs ?? []
  if (tabs.length === 0) {
    return 'No BOT sessions yet'
  }
  const active = tabs.find((tab) => tab.isActive) ?? tabs[0]
  const task = tabs.map((tab) => tab.task).find((entry) => entry?.title) ?? active?.task
  const agent =
    active?.agent ?? data.agents?.recommended?.agent ?? data.agents?.defaultAgent ?? null
  const model = active?.model ?? data.agents?.recommended?.model ?? null
  const parts: string[] = []
  if (agent) {
    parts.push(agent)
  }
  if (model) {
    parts.push(model)
  }
  if (task?.title) {
    parts.push(task.title)
  }
  parts.push(`${tabs.length} session${tabs.length === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

export function MobileHomeBotCard(props: {
  hostName: string
  data: MobileHomeBotData | undefined
  onOpen: () => void
}) {
  const tabs = props.data?.status?.tabs ?? []
  const cardState = botCardState(tabs)
  const dotStyle =
    cardState === 'running'
      ? styles.dotLive
      : cardState === 'unread'
        ? styles.dotUnread
        : styles.dotIdle
  return (
    <Pressable
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      onPress={props.onOpen}
      accessibilityRole="button"
      accessibilityLabel={`Open Deep Agent BOT on ${props.hostName}`}
    >
      <View style={styles.icon}>
        <Bot size={18} color={colors.textSecondary} />
      </View>
      <View style={styles.main}>
        <View style={styles.titleRow}>
          <View style={[styles.dotInner, dotStyle]} />
          <Text style={styles.title}>Deep Agent BOT</Text>
        </View>
        <Text style={styles.subtitle} numberOfLines={1}>
          {props.hostName}
          {'  ·  '}
          {botSubtitle(props.data ?? { status: null, agents: null })}
        </Text>
      </View>
      <ChevronRight size={16} color={colors.textMuted} />
    </Pressable>
  )
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.bgPanel,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radii.card,
    minHeight: 64,
    paddingLeft: spacing.md,
    paddingRight: spacing.md,
    paddingVertical: 10
  },
  cardPressed: { backgroundColor: colors.bgRaised },
  icon: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: colors.bgRaised,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12
  },
  main: { flex: 1, minWidth: 0 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dotInner: { width: 8, height: 8, borderRadius: 4 },
  dotLive: { backgroundColor: colors.statusGreen },
  dotUnread: { backgroundColor: colors.statusAmber },
  dotIdle: { backgroundColor: colors.textMuted },
  title: { fontSize: 13, fontWeight: '600', color: colors.textPrimary },
  subtitle: { fontSize: 12, color: colors.textSecondary, marginTop: 2 }
})
