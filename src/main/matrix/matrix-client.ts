// The only file that touches the Matrix SDK: login, the encrypted sync loop, trust-checked
// decryption and sending. Pinned to @vector-im/matrix-bot-sdk 0.12.0; it reaches two internals
// (crypto.engine and OlmMachine.initialize) that the SDK does not expose.
import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type OlmMachine, RoomId, UserId } from '@matrix-org/matrix-sdk-crypto-nodejs'
import {
  MatrixClient,
  RustSdkCryptoStorageProvider,
  SimpleFsStorageProvider
} from '@vector-im/matrix-bot-sdk'
import {
  cryptoEngine,
  ensureMatrixIdentity,
  refreshMatrixUserKeys,
  MATRIX_STORE_SQLITE as STORE_SQLITE,
  openSealedMatrixCrypto
} from './matrix-crypto-setup'
import { matrixSecrets as secrets, quietSdkLogs, redactMatrixSecrets } from './matrix-login'
import { mentionsMatrixUser } from './matrix-addressing'
import type { MatrixAccount } from './matrix-credential-store'
import type { MatrixInboundMessage } from './matrix-router'

// const enums of the crypto module, which isolatedModules cannot import by name.
const SHIELD_NONE = 2
// ShieldStateCode.UnknownDevice and .UnsignedDevice
const STALE_KEY_CODES = [1, 2]

type RawEvent = {
  event_id?: string
  sender?: string
  type?: string
  origin_server_ts?: number
  content?: Record<string, unknown> & {
    msgtype?: unknown
    body?: unknown
    'm.relates_to'?: { rel_type?: unknown }
    'm.new_content'?: unknown
  }
}
export type MatrixClientHandlers = {
  onMessage: (message: MatrixInboundMessage) => void
  /** An encrypted message the bot holds no key for. */
  onUndecryptable: (roomId: string, sender: string, eventId: string, sentAt: number) => void
  onInvite: (roomId: string, inviter: string) => void
}

// One at a time: the passphrase is passed by briefly wrapping a static the SDK calls.

export class MatrixAccountClient {
  private client: MatrixClient | null = null
  private stopped = false
  private displayName: string | undefined
  private readonly memberCounts = new Map<string, number>()
  private readonly handledEncrypted = new Set<string>()
  // One event at a time, so two quick messages reach the bot in the order they were sent.
  private queue: Promise<void> = Promise.resolve()
  deviceVerified = false
  private readonly keysAskedAt = new Map<string, number>()
  lastError: string | undefined

  constructor(
    private readonly account: MatrixAccount,
    private readonly dir: string,
    private readonly handlers: MatrixClientHandlers
  ) {}

  /** Opens the crypto store, makes sure the device is cross-signed, and starts syncing.
   *  Returns a recovery key when a new cryptographic identity was created. */
  /** `password`: only at first link, to replace an identity an earlier link left on the account. */
  async start(password?: string): Promise<string | undefined> {
    quietSdkLogs()
    secrets.add(this.account.accessToken)
    secrets.add(this.account.cryptoPassphrase)
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const store = new RustSdkCryptoStorageProvider(join(this.dir, 'crypto'), STORE_SQLITE)
    const client = new MatrixClient(
      this.account.homeserverUrl,
      this.account.accessToken,
      new SimpleFsStorageProvider(join(this.dir, 'sync.json')),
      store
    )
    this.client = client
    const who = await client.getWhoAmI()
    if (who.user_id !== this.account.userId || who.device_id !== this.account.deviceId) {
      throw new Error('matrix_account_mismatch')
    }
    const path = await store.getMachineStoragePath(who.device_id)
    await openSealedMatrixCrypto(client, this.account, path)
    const identity = await ensureMatrixIdentity(client, this.account, password)
    this.deviceVerified = identity.verified
    this.lastError = identity.verified ? this.lastError : 'device_not_verified'
    const recoveryKey = identity.recoveryKey
    this.displayName = await client
      .getUserProfile(this.account.userId)
      .then((profile: { displayname?: string }) => profile?.displayname)
      .catch(() => undefined)
    this.listen(client)
    if (this.stopped) {
      return recoveryKey
    }
    await client.start()
    return recoveryKey
  }

  stop(): void {
    this.stopped = true
    this.client?.stop()
    this.client?.removeAllListeners()
    try {
      this.machine()?.close()
    } catch {
      // Already closed.
    }
    this.client = null
  }

  /** Logs the device out and deletes its keys: the device is gone for good. */
  async destroy(): Promise<void> {
    const client =
      this.client ?? new MatrixClient(this.account.homeserverUrl, this.account.accessToken)
    await client.doRequest('POST', '/_matrix/client/v3/logout').catch(() => undefined)
    this.stop()
    await rm(this.dir, { recursive: true, force: true })
    secrets.delete(this.account.accessToken)
  }

  async join(roomId: string): Promise<void> {
    await this.live().joinRoom(roomId)
  }

  async sendText(roomId: string, body: string, html: string | null, key: string): Promise<void> {
    const client = this.live()
    const message = {
      msgtype: 'm.text',
      body,
      ...(html ? { format: 'org.matrix.custom.html', formatted_body: html } : {})
    }
    const encrypted = await client.crypto.isRoomEncrypted(roomId)
    const content = encrypted
      ? await client.crypto.encryptRoomEvent(roomId, 'm.room.message', message)
      : message
    // The same key always gives the same transaction id, so a retry never posts twice.
    const txn = createHash('sha256').update(key).digest('hex').slice(0, 32)
    const type = encrypted ? 'm.room.encrypted' : 'm.room.message'
    await client.doRequest(
      'PUT',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${type}/${txn}`,
      null,
      content
    )
  }

  async react(roomId: string, eventId: string, emoji: string): Promise<void> {
    await this.live().sendRawEvent(roomId, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key: emoji }
    })
  }

  async setTyping(roomId: string, typing: boolean): Promise<void> {
    await this.client?.setTyping(roomId, typing, 60_000).catch(() => undefined)
  }

  private live(): MatrixClient {
    if (!this.client || this.stopped) {
      throw new Error('matrix_not_connected')
    }
    return this.client
  }

  private machine(): OlmMachine | undefined {
    return cryptoEngine(this.client)?.machine
  }

  private listen(client: MatrixClient): void {
    client.on('room.invite', (roomId: string, event: RawEvent) => {
      if (event.sender) {
        this.handlers.onInvite(roomId, event.sender)
      }
    })
    client.on('room.event', (roomId: string, event: RawEvent) => {
      if (event.type === 'm.room.member') {
        this.memberCounts.delete(roomId)
      }
    })
    client.on('room.encrypted_event', (roomId: string, event: RawEvent) => {
      if (event.event_id) {
        this.handledEncrypted.add(event.event_id)
        if (this.handledEncrypted.size > 2000) {
          const [oldest] = this.handledEncrypted
          this.handledEncrypted.delete(oldest)
        }
      }
      this.inOrder(() => this.onEncrypted(client, roomId, event))
    })
    client.on('room.message', (roomId: string, event: RawEvent) => {
      // The SDK re-emits decrypted events here without their trust data; those went the other way.
      if (event.event_id && !this.handledEncrypted.has(event.event_id)) {
        this.inOrder(() => this.emitMessage(client, roomId, event, event.content ?? {}, 'plain'))
      }
    })
  }

  private inOrder(run: () => Promise<void>): void {
    this.queue = this.queue
      .then(run)
      .catch((error: unknown) =>
        console.warn('[matrix] event handling failed:', redactMatrixSecrets(error))
      )
  }

  private async onEncrypted(client: MatrixClient, roomId: string, event: RawEvent): Promise<void> {
    const machine = this.machine()
    if (!machine || !event.sender || !event.event_id) {
      return
    }
    const decrypt = async () => {
      const decrypted = await machine.decryptRoomEvent(JSON.stringify(event), new RoomId(roomId))
      const shield = decrypted.shieldState(false)
      const clear: RawEvent = JSON.parse(decrypted.event)
      return {
        clear,
        code: shield?.code,
        // Only a device its owner cross-signed, on the account the server names, counts.
        verified: shield?.color === SHIELD_NONE && decrypted.sender?.toString() === event.sender
      }
    }
    let result: Awaited<ReturnType<typeof decrypt>>
    const now = Date.now()
    try {
      result = await decrypt()
      const asked = this.keysAskedAt.get(event.sender) ?? 0
      if (!result.verified && STALE_KEY_CODES.includes(result.code ?? -1) && asked < now - 60_000) {
        // Our copy of the sender's keys may be stale: download them (at most once a minute) and look again.
        this.keysAskedAt.set(event.sender, now)
        await refreshMatrixUserKeys(client, new UserId(event.sender))
        result = await decrypt()
      }
    } catch {
      this.handlers.onUndecryptable(
        roomId,
        event.sender,
        event.event_id,
        event.origin_server_ts ?? 0
      )
      return
    }
    if (result.clear.type !== 'm.room.message') {
      return
    }
    await this.emitMessage(
      client,
      roomId,
      event,
      result.clear.content ?? {},
      result.verified ? 'verified' : 'unverified'
    )
  }

  private async emitMessage(
    client: MatrixClient,
    roomId: string,
    event: RawEvent,
    content: NonNullable<RawEvent['content']>,
    trust: MatrixInboundMessage['trust']
  ): Promise<void> {
    if (!event.event_id || !event.sender || event.sender === this.account.userId) {
      return
    }
    this.handlers.onMessage({
      roomId,
      eventId: event.event_id,
      sender: event.sender,
      sentAt: event.origin_server_ts ?? 0,
      trust,
      msgtype: typeof content.msgtype === 'string' ? content.msgtype : '',
      body: typeof content.body === 'string' ? content.body : '',
      isEdit:
        content['m.relates_to']?.rel_type === 'm.replace' || content['m.new_content'] !== undefined,
      mentionsBot: mentionsMatrixUser(content, this.account.userId),
      memberCount: await this.memberCount(client, roomId),
      ...(this.displayName ? { botDisplayName: this.displayName } : {})
    })
  }

  private async memberCount(client: MatrixClient, roomId: string): Promise<number> {
    const known = this.memberCounts.get(roomId)
    if (known !== undefined) {
      return known
    }
    // Unknown counts as a group: a room is a DM only when the server says two people are in it.
    const count = await client
      .getRoomMembers(roomId, undefined, ['join', 'invite'])
      .then((members) => members.length)
      .catch(() => Number.POSITIVE_INFINITY)
    if (Number.isFinite(count)) {
      this.memberCounts.set(roomId, count)
    }
    return count
  }
}
