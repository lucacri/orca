// Each host's linked Matrix accounts (fork-only connector), read on demand and after any change.
import {
  BOT_MATRIX_OFF,
  type ConnectorMatrixState
} from '../../../shared/connector-bot-matrix-contract'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { connectorHostCall } from './bot-connector-host-calls'
import { createConnectorHostState } from './connector-host-state'

export type BotMatrixView =
  | { status: 'loading' }
  | { status: 'off' }
  | { status: 'ready'; matrix: ConnectorMatrixState }
  | { status: 'failed'; error: string }

export type BotMatrixAction =
  | {
      action: 'connect'
      botId: string
      homeserverUrl: string
      user: string
      password: string
      ownerUserId: string
    }
  | { action: 'disconnect'; accountId: string }
  | { action: 'retry'; accountId: string }
  | { action: 'setAllowed'; accountId: string; userIds: string[] }

const matrix = createConnectorHostState<BotMatrixView>({
  loading: { status: 'loading' },
  ask: async (hostId) => {
    try {
      const result = await connectorHostCall<ConnectorMatrixState>(hostId, 'bots.matrix.setup', {
        action: 'state'
      })
      return result.ok
        ? { status: 'ready', matrix: result.value }
        : // A host without this fork's build has no such method: it simply has no Matrix.
          result.error === BOT_MATRIX_OFF || /method|unknown|not.?found/i.test(result.error)
          ? { status: 'off' }
          : { status: 'failed', error: result.error }
    } catch {
      return { status: 'off' }
    }
  },
  shape: (view) => (view.status === 'ready' ? JSON.stringify(view.matrix.accounts) : null),
  returnUrl: () => null,
  followBotsSettings: (view) => view.status === 'ready' || view.status === 'failed'
})

export const useBotMatrix = matrix.useView
export const refreshBotMatrix = matrix.refresh

/** Runs one change on the bot's host; the error is one of the connector's short codes. */
export async function runBotMatrix(
  hostId: ExecutionHostId,
  action: BotMatrixAction
): Promise<string | null> {
  try {
    // Login, key upload and the first sync can take a while on a slow homeserver.
    const result = await connectorHostCall<ConnectorMatrixState>(
      hostId,
      'bots.matrix.setup',
      action,
      120_000
    )
    return result.ok ? null : result.error
  } catch {
    return 'connect_failed'
  } finally {
    await refreshBotMatrix(hostId)
  }
}
