// Lazy host for the fork-only Matrix connector: owns the sealed accounts file, one client per
// account, the router and the bridge.
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { Bot } from '../../shared/bot-types'
import {
  BOT_MATRIX_OFF,
  type BotMatrixError,
  type ConnectorMatrixAccountStatus,
  type ConnectorMatrixConnectInput
} from '../../shared/connector-bot-matrix-contract'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { isMatrixUserId } from './matrix-addressing'
import { MatrixBridge } from './matrix-bridge'
import { MatrixAccountClient } from './matrix-client'
import {
  MatrixConnectError,
  matrixPasswordLogin,
  normalizeHomeserverUrl,
  redactMatrixSecrets
} from './matrix-login'
import {
  defaultMatrixCredentialStorePath,
  MatrixCredentialStore,
  matrixStateFolder,
  type MatrixAccount
} from './matrix-credential-store'
import { MatrixRouter } from './matrix-router'
import { MatrixStateStore } from './matrix-state-store'
import { matrixConnectorOn } from './matrix-switch'

export type MatrixHostServiceDeps = {
  userDataPath: string
  getBots: () => readonly Bot[]
  seam: () => Promise<ExternalConversationSeam | null>
  host: () => ExternalConversationHost
  replyJournal?: () => ConnectorReplyJournal | null
  credentialStore?: MatrixCredentialStore
  isEnabled?: () => boolean
  now?: () => number
  onStateChanged?: () => void
}

type Live = {
  account: MatrixAccount
  client: MatrixAccountClient
  state: ConnectorMatrixAccountStatus['state']
}

export class MatrixHostService {
  readonly credentialStore: MatrixCredentialStore
  private readonly stateStore: MatrixStateStore
  private readonly router: MatrixRouter
  private readonly bridge: MatrixBridge
  private readonly live = new Map<string, Live>()
  private readonly isEnabled: () => boolean
  private started = false

  constructor(private readonly deps: MatrixHostServiceDeps) {
    this.isEnabled = deps.isEnabled ?? matrixConnectorOn
    this.credentialStore =
      deps.credentialStore ??
      new MatrixCredentialStore(defaultMatrixCredentialStorePath(deps.userDataPath))
    this.stateStore = new MatrixStateStore(join(this.folder(), 'state.json'))
    this.router = new MatrixRouter({ now: deps.now })
    this.bridge = new MatrixBridge({
      seam: deps.seam,
      host: deps.host,
      journal:
        deps.replyJournal ??
        (() => getStructuredAgentSessionHost()?.deps.store.connectorReplies() ?? null),
      router: this.router,
      stateStore: this.stateStore,
      getAccount: (id) => this.live.get(id)?.account ?? null,
      getClient: (id) => this.live.get(id)?.client ?? null,
      getBot: (botId) => this.findBot(botId),
      listAccountIds: () => [...this.live.keys()],
      now: deps.now
    })
  }

  private folder = (): string => matrixStateFolder(this.deps.userDataPath)
  private findBot = (botId: string): Bot | null =>
    this.deps.getBots().find((bot) => bot.id === botId) ?? null
  private isLive = (): boolean => this.started && this.isEnabled()

  async start(): Promise<void> {
    if (this.started || !this.isEnabled()) {
      return
    }
    this.started = true
    await this.stateStore.load()
    const saved = await this.credentialStore.list()
    if (!this.started) {
      return
    }
    for (const account of saved) {
      // The file is machine-wide: an unknown bot's account may be another profile's, so skip it.
      if (this.findBot(account.botId)) {
        void this.activate(account)
      }
    }
    void this.bridge.startWatching().then(() => this.bridge.drain())
  }

  stop(): void {
    this.started = false
    this.bridge.stop()
    for (const entry of this.live.values()) {
      entry.client.stop()
      this.router.clearAccount(entry.account.accountId)
    }
    this.live.clear()
  }

  /** Logs the bot's Matrix account in, seals its token, and starts listening. */
  async connect(input: ConnectorMatrixConnectInput): Promise<ConnectorMatrixAccountStatus> {
    if (!this.isLive()) {
      throw new Error(BOT_MATRIX_OFF)
    }
    const ownerUserId = input.ownerUserId.trim()
    if (!this.findBot(input.botId)) {
      throw new MatrixConnectError('bot_not_found')
    }
    if (!isMatrixUserId(ownerUserId)) {
      throw new MatrixConnectError('owner_invalid')
    }
    const saved = await this.credentialStore.list()
    if (saved.some((entry) => entry.botId === input.botId)) {
      throw new MatrixConnectError('bot_already_linked')
    }
    let homeserverUrl: string
    try {
      homeserverUrl = normalizeHomeserverUrl(input.homeserverUrl)
    } catch {
      throw new MatrixConnectError('homeserver_url_invalid')
    }
    const bot = this.findBot(input.botId)
    const login = await matrixPasswordLogin(
      homeserverUrl,
      input.user.trim(),
      input.password,
      `Orca (${bot?.name ?? 'bot'})`
    ).catch((error: unknown) => {
      console.warn('[matrix] login failed:', redactMatrixSecrets(error))
      throw new MatrixConnectError('login_failed')
    })
    const account: MatrixAccount = {
      ...login,
      accountId: randomBytes(6).toString('hex'),
      botId: input.botId,
      cryptoPassphrase: randomBytes(32).toString('base64'),
      ownerUserId,
      allowedUserIds: [],
      linkedAt: this.deps.now?.() ?? Date.now()
    }
    const client = this.newClient(account)
    const refuse = async (code: BotMatrixError): Promise<never> => {
      // The fresh device must not linger on the server when the link is refused.
      await client.destroy().catch(() => undefined)
      throw new MatrixConnectError(code)
    }
    if (login.userId === ownerUserId) {
      return refuse('account_is_owner')
    }
    if (saved.some((entry) => entry.userId === login.userId)) {
      return refuse('account_in_use')
    }
    try {
      await this.credentialStore.save(account)
    } catch (error) {
      console.warn('[matrix] could not seal the account:', redactMatrixSecrets(error))
      return refuse('encryption_unavailable')
    }
    const entry: Live = { account, client, state: 'connecting' }
    this.live.set(account.accountId, entry)
    if (!(await this.startClient(entry, input.password))) {
      await this.disconnect(account.accountId)
      throw new MatrixConnectError('connect_failed')
    }
    return this.toStatus(entry)
  }

  async disconnect(accountId: string): Promise<void> {
    const entry = this.live.get(accountId)
    this.live.delete(accountId)
    this.bridge.clearAccount(accountId)
    this.router.clearAccount(accountId)
    const saved = (await this.credentialStore.list()).find((a) => a.accountId === accountId)
    // An account that never came up this run still has a device and keys to remove.
    const client = entry?.client ?? (saved ? this.newClient(saved) : null)
    await client?.destroy().catch(() => undefined)
    await this.credentialStore.delete(accountId)
    await this.stateStore.purge(accountId).catch(() => undefined)
    this.deps.onStateChanged?.()
  }

  async forgetBot(botId: string): Promise<void> {
    for (const account of await this.credentialStore.list()) {
      if (account.botId === botId) {
        await this.disconnect(account.accountId)
      }
    }
  }

  /** Replaces who, besides the owner, may ask. */
  async setAllowed(accountId: string, userIds: readonly string[]): Promise<boolean> {
    const entry = this.live.get(accountId)
    const allowedUserIds = [...new Set(userIds.map((id) => id.trim()))].filter(
      (id) => id !== entry?.account.ownerUserId && id !== entry?.account.userId
    )
    if (!entry || !allowedUserIds.every(isMatrixUserId)) {
      return false
    }
    const updated = await this.credentialStore.update(accountId, { allowedUserIds })
    if (!updated || this.live.get(accountId) !== entry) {
      return false
    }
    entry.account = updated
    this.deps.onStateChanged?.()
    return true
  }

  retry(accountId: string): boolean {
    const entry = this.live.get(accountId)
    if (!entry || !this.isLive() || entry.state !== 'failed') {
      return false
    }
    entry.client.stop()
    void this.activate(entry.account)
    return true
  }

  listStatuses = (): ConnectorMatrixAccountStatus[] =>
    [...this.live.values()].map((entry) => this.toStatus(entry))
  repliesFilled = (): void => void this.bridge.drain().catch(() => undefined)

  private newClient(account: MatrixAccount): MatrixAccountClient {
    const current = (): MatrixAccount | null => this.live.get(account.accountId)?.account ?? null
    return new MatrixAccountClient(account, join(this.folder(), account.accountId), {
      onMessage: (message) => {
        const now = current()
        if (now) {
          void this.bridge
            .handleInbound(now, message)
            .catch((error: unknown) =>
              console.warn('[matrix] message handling failed:', redactMatrixSecrets(error))
            )
        }
      },
      onUndecryptable: (roomId, sender, eventId, sentAt) => {
        const now = current()
        if (now) {
          void this.bridge
            .handleUndecryptable(now, { roomId, sender, eventId, sentAt })
            .catch(() => undefined)
        }
      },
      onInvite: (roomId, inviter) => {
        const entry = this.live.get(account.accountId)
        // Only the owner can bring the bot into a room; any other invite is left unanswered.
        if (!entry || inviter !== entry.account.ownerUserId) {
          console.warn('[matrix] ignored a room invite that did not come from the owner')
          return
        }
        void entry.client
          .join(roomId)
          .catch((error: unknown) =>
            console.warn('[matrix] could not join a room:', redactMatrixSecrets(error))
          )
      }
    })
  }

  private activate(account: MatrixAccount): Promise<boolean> {
    const entry: Live = { account, client: this.newClient(account), state: 'connecting' }
    this.live.set(account.accountId, entry)
    return this.startClient(entry)
  }

  private async startClient(entry: Live, password?: string): Promise<boolean> {
    const { accountId } = entry.account
    try {
      const recoveryKey = await entry.client.start(password)
      if (this.live.get(accountId) !== entry) {
        entry.client.stop()
        return false
      }
      if (recoveryKey) {
        entry.account =
          (await this.credentialStore.update(accountId, { recoveryKey })) ?? entry.account
      }
      entry.state = 'connected'
      void this.bridge.startWatching().then(() => this.bridge.drain(accountId))
      return true
    } catch (error) {
      console.warn('[matrix] could not start an account:', redactMatrixSecrets(error))
      if (this.live.get(accountId) === entry) {
        entry.state = 'failed'
        entry.client.lastError ??= 'start_failed'
      }
      return false
    } finally {
      this.deps.onStateChanged?.()
    }
  }

  private toStatus({ account, client, state }: Live): ConnectorMatrixAccountStatus {
    return {
      accountId: account.accountId,
      botId: account.botId,
      userId: account.userId,
      homeserverUrl: account.homeserverUrl,
      ownerUserId: account.ownerUserId,
      allowedUserIds: account.allowedUserIds,
      state,
      deviceVerified: client.deviceVerified,
      ...(client.lastError ? { lastError: client.lastError } : {})
    }
  }
}
