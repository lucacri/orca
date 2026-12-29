// Host RPC for the fork-only Matrix connector: state, connect, disconnect, retry and who can ask.
import {
  BOT_MATRIX_OFF,
  type ConnectorMatrixState
} from '../../../../../../shared/connector-bot-matrix-contract'
import { BotMatrixSetup } from '../../../../../../shared/rpc-contract/bots-matrix-params'
import { botShareLocalConnectorAnswer } from '../../../../../bots/team-share/bot-share-connector-views'
import { botShareScopeOf } from '../../../../../bots/team-share/bot-share-chats'
import { createLocalConnectorRpc } from '../../../../../connector-cloud/local-connector-host-rpc'
import { matrixHostSlot, type MatrixHostService } from '../../../../../matrix/matrix-host-install'
import { matrixConnectorOn } from '../../../../../matrix/matrix-switch'
import type { RpcContext } from '../../../core'
import { defineMethod } from '../../../core'

const matrixRpc = createLocalConnectorRpc<RpcContext, MatrixHostService, never>({
  offError: BOT_MATRIX_OFF,
  isEnabled: matrixConnectorOn,
  getHost: () => matrixHostSlot.host,
  getLifecycle: () => matrixHostSlot.lifecycle,
  isTeammate: (ctx) => botShareScopeOf(ctx) !== null,
  teammateAnswer: botShareLocalConnectorAnswer,
  // An unreadable accounts file is never overwritten from here: its devices would be orphaned.
  overwriteCredentials: () => Promise.reject(new Error('credentials_unreadable'))
})

export const BOT_MATRIX_SETUP = defineMethod({
  name: 'bots.matrix.setup',
  permission: 'accounts-admin',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: BotMatrixSetup,
  handler: async (action, ctx) => {
    if (action.action === 'state') {
      return matrixRpc.readState<ConnectorMatrixState>(
        ctx,
        (host) => ({ accounts: host.listStatuses() }),
        { accounts: [] }
      )
    }
    // Changes come only from this computer's own window, never a paired phone or another agent.
    if (ctx.caller?.kind !== 'desktop' || ctx.pairedDeviceId) {
      return { ok: false as const, error: 'local_only' }
    }
    return matrixRpc.withHost<ConnectorMatrixState>(ctx, async (host) => {
      try {
        if (action.action === 'connect') {
          await host.connect(action)
        } else if (action.action === 'disconnect') {
          await host.disconnect(action.accountId)
        } else if (action.action === 'retry') {
          host.retry(action.accountId)
        } else if (!(await host.setAllowed(action.accountId, action.userIds))) {
          return { ok: false, error: 'not_connected' }
        }
        return { ok: true, value: { accounts: host.listStatuses() } }
      } catch (error) {
        // Only the connector's own short codes leave the host; never an SDK error's text.
        const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : ''
        return { ok: false, error: code || 'connect_failed' }
      }
    })
  }
})
