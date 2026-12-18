// The only file that touches the Matrix SDK: login, the encrypted sync loop, trust-checked
// decryption and sending. Pinned to @vector-im/matrix-bot-sdk 0.12.0; it reaches two internals
// (crypto.engine and OlmMachine.initialize) that the SDK does not expose.
import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { OlmMachine, RoomId, UserId } from '@matrix-org/matrix-sdk-crypto-nodejs'
import {
  MatrixClient,
  RustSdkCryptoStorageProvider,
  SimpleFsStorageProvider
} from '@vector-im/matrix-bot-sdk'
import { matrixSecrets as secrets, quietSdkLogs, redactMatrixSecrets } from './matrix-login'
import { mentionsMatrixUser } from './matrix-addressing'
import type { MatrixAccount } from './matrix-credential-store'
import type { MatrixInboundMessage } from './matrix-router'

// const enums of the crypto module, which isolatedModules cannot import by name.
const STORE_SQLITE = 0
const SHIELD_NONE = 2
const SHIELD_CODE_UNKNOWN_DEVICE = 1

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
type CryptoEngine = { machine: OlmMachine; run(): Promise<void> }
function cryptoEngine(client: MatrixClient | null): CryptoEngine | undefined {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the SDK keeps its engine private; 0.12.0 (pinned exactly) has these two members, and both uses tolerate undefined.
  return (client?.crypto as unknown as { engine?: CryptoEngine } | undefined)?.engine
}

export type MatrixClientHandlers = {
  onMessage: (message: MatrixInboundMessage) => void
  /** An encrypted message the bot holds no key for. */
  onUndecryptable: (roomId: string, sender: string, eventId: string, sentAt: number) => void
  onInvite: (roomId: string, inviter: string) => void
}

// One at a time: the passphrase is passed by briefly wrapping a static the SDK calls.
let preparing: Promise<void> = Promise.resolve()

export class MatrixAccountClient {
  private client: MatrixClient | null = null
  private stopped = false
  private displayName: string | undefined
  private readonly memberCounts = new Map<string, number>()
  private readonly handledEncrypted = new Set<string>()
  // One event at a time, so two quick messages reach the bot in the order they were sent.
  private queue: Promise<void> = Promise.resolve()
  deviceVerified = false
  lastError: string | undefined

  constructor(
    private readonly account: MatrixAccount,
    private readonly dir: string,
    private readonly handlers: MatrixClientHandlers
  ) {}

  /** Opens the crypto store, makes sure the device is cross-signed, and starts syncing.
   *  Returns a recovery key when a new cryptographic identity was created. */
  async start(): Promise<string | undefined> {
    quietSdkLogs()
    secrets.add(this.account.accessToken)
    secrets.add(this.account.cryptoPassphrase)
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const client = new MatrixClient(
      this.account.homeserverUrl,
      this.account.accessToken,
      new SimpleFsStorageProvider(join(this.dir, 'sync.json')),
      new RustSdkCryptoStorageProvider(join(this.dir, 'crypto'), STORE_SQLITE)
    )
    this.client = client
    await this.prepareSealed(client)
    const who = await client.getWhoAmI()
    if (who.user_id !== this.account.userId || who.device_id !== this.account.deviceId) {
      throw new Error('matrix_account_mismatch')
    }
    const recoveryKey = await this.ensureIdentity(client)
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

  // The SDK opens its key store with an empty passphrase; this run of prepare() gets ours instead.
  private prepareSealed(client: MatrixClient): Promise<void> {
    const run = preparing.then(async () => {
      const original = OlmMachine.initialize
      OlmMachine.initialize = (userId, deviceId, path, _passphrase, type) =>
        original.call(OlmMachine, userId, deviceId, path, this.account.cryptoPassphrase, type)
      try {
        await client.crypto.prepare()
      } finally {
        OlmMachine.initialize = original
      }
    })
    preparing = run.catch(() => undefined)
    return run
  }

  private async ensureIdentity(client: MatrixClient): Promise<string | undefined> {
    const machine = this.machine()
    if (!machine) {
      throw new Error('matrix_crypto_unavailable')
    }
    const signed = async (): Promise<boolean> =>
      Boolean((await machine.getDevice(machine.userId, machine.deviceId))?.isCrossSignedByOwner())
    let recoveryKey: string | undefined
    try {
      if (!(await signed())) {
        if (this.account.recoveryKey) {
          await client.crypto.confirmIdentityWithRecoveryKey(this.account.recoveryKey)
        } else {
          recoveryKey = await client.crypto.createIdentity()
        }
      }
      this.deviceVerified = await signed()
    } catch (error) {
      // Still syncs: an unsigned device can read what is sent to it, but Element may refuse to send.
      this.lastError = 'device_not_verified'
      console.warn('[matrix] could not cross-sign this device:', redactMatrixSecrets(error))
    }
    return recoveryKey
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
    try {
      result = await decrypt()
      if (!result.verified && result.code === SHIELD_CODE_UNKNOWN_DEVICE) {
        // The sender's device list may not be fetched yet: fetch it and look once more.
        await machine.updateTrackedUsers([new UserId(event.sender)])
        await cryptoEngine(client)?.run()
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
