import { useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { fetchMobileHomeBot } from '../home/mobile-home-host-requests'
import type { MobileHomeBotData } from '../bot/MobileHomeBotCard'
import type { RpcClient } from '../transport/rpc-client'
import type { ConnectionState } from '../transport/types'

/** BOT card data for the pinned card on the host project list. Same decorative
 *  policy as the Home card: refetch on focus and reconnect, never surface errors. */
export function useHostBotCardData(args: {
  client: RpcClient | null
  connState: ConnectionState
  hostId: string | undefined
}): MobileHomeBotData | undefined {
  const { client, connState, hostId } = args
  const [botByHost, setBotByHost] = useState<Record<string, MobileHomeBotData>>({})
  useFocusEffect(
    useCallback(() => {
      let stale = false
      if (client && hostId && connState === 'connected') {
        fetchMobileHomeBot(client, hostId, setBotByHost, () => stale)
      }
      return () => {
        stale = true
      }
    }, [client, connState, hostId])
  )
  return hostId ? botByHost[hostId] : undefined
}
