// Fork-only Matrix connector: what the host tells the settings UI. Never a token, password or key.
export const BOT_MATRIX_OFF = 'matrix_off'

export const BOT_MATRIX_ERRORS = [
  'bot_not_found',
  'not_connected',
  /** This Orca bot already has a Matrix account. */
  'bot_already_linked',
  /** That Matrix account is linked to another Orca bot. */
  'account_in_use',
  /** The bot must have its own Matrix account, not the owner's. */
  'account_is_owner',
  'owner_invalid',
  'homeserver_url_invalid',
  /** The homeserver refused the user or password. */
  'login_failed',
  /** The OS keychain is unavailable, so nothing can be stored safely. */
  'encryption_unavailable',
  'connect_failed'
] as const
export type BotMatrixError = (typeof BOT_MATRIX_ERRORS)[number]

export type ConnectorMatrixAccountStatus = {
  accountId: string
  botId: string
  userId: string
  homeserverUrl: string
  ownerUserId: string
  allowedUserIds: string[]
  state: 'connecting' | 'connected' | 'failed'
  /** Whether the bot's own device is cross-signed, which Element needs before it sends it keys. */
  deviceVerified: boolean
  lastError?: string
}

export type ConnectorMatrixState = { accounts: ConnectorMatrixAccountStatus[] }

export type ConnectorMatrixConnectInput = {
  botId: string
  homeserverUrl: string
  user: string
  password: string
  ownerUserId: string
}
