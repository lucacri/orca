// Opens the bot's encrypted key store and cross-signs its device. Reaches SDK internals
// (crypto.engine, RustEngine) that @vector-im/matrix-bot-sdk 0.12.0, pinned exactly, does not expose.
import { DeviceId, OlmMachine, UserId } from '@matrix-org/matrix-sdk-crypto-nodejs'
import type { MatrixClient } from '@vector-im/matrix-bot-sdk'
import { RustEngine } from '@vector-im/matrix-bot-sdk/lib/e2ee/RustEngine'
import type { MatrixAccount } from './matrix-credential-store'
import { redactMatrixSecrets } from './matrix-login'

// StoreType.Sqlite: a const enum of the crypto module, which isolatedModules cannot import by name.
export const MATRIX_STORE_SQLITE = 0

type CryptoEngine = { machine: OlmMachine; run(): Promise<void> }
export function cryptoEngine(client: MatrixClient | null): CryptoEngine | undefined {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the SDK keeps its engine private; 0.12.0 has these two members, and every use tolerates undefined.
  return (client?.crypto as unknown as { engine?: CryptoEngine } | undefined)?.engine
}

/** What CryptoClient.prepare() does, except the key store is locked with our passphrase: the
 *  SDK passes an empty one, and the native OlmMachine.initialize cannot be patched. */
export async function openSealedMatrixCrypto(
  client: MatrixClient,
  account: MatrixAccount,
  storePath: string
): Promise<void> {
  await client.cryptoStore.setDeviceId(account.deviceId)
  const machine = await OlmMachine.initialize(
    new UserId(account.userId),
    new DeviceId(account.deviceId),
    storePath,
    account.cryptoPassphrase,
    MATRIX_STORE_SQLITE
  )
  const engine = new RustEngine(machine, client)
  await engine.run()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: these are the fields CryptoClient.prepare() sets in 0.12.0; TS-private only, plain properties at runtime.
  Object.assign(client.crypto as unknown as Record<string, unknown>, {
    deviceId: account.deviceId,
    engine,
    deviceCurve25519: machine.identityKeys.curve25519.toBase64(),
    deviceEd25519: machine.identityKeys.ed25519.toBase64(),
    ready: true
  })
  client.emit('crypto.ready')
}

/** Downloads a user's device and identity keys now. The local copy can lag: a signature made a
 *  moment ago, or a device first learned from its own message, is not in what a sync brought. */
export async function refreshMatrixUserKeys(client: MatrixClient, userId: UserId): Promise<void> {
  const machine = cryptoEngine(client)?.machine
  if (machine) {
    await new RustEngine(machine, client).processOutgoingRequests([
      machine.queryKeysForUsers([userId])
    ])
  }
}

/** Whether this device is signed by its own account, per the server's current copy of its keys. */
async function matrixDeviceSigned(client: MatrixClient): Promise<boolean> {
  const machine = cryptoEngine(client)?.machine
  if (!machine) {
    return false
  }
  await refreshMatrixUserKeys(client, machine.userId)
  return Boolean(
    (await machine.getDevice(machine.userId, machine.deviceId))?.isCrossSignedByOwner()
  )
}

/** Cross-signs this device, creating the account's identity on first use. Returns the recovery
 *  key only when it made one. Never throws: an unsigned device still syncs. */
export async function ensureMatrixIdentity(
  client: MatrixClient,
  account: MatrixAccount,
  password?: string
): Promise<{ verified: boolean; recoveryKey?: string }> {
  const savedRecoveryKey = account.recoveryKey
  const engine = cryptoEngine(client)
  if (!engine) {
    throw new Error('matrix_crypto_unavailable')
  }
  const signed = (): Promise<boolean> => matrixDeviceSigned(client)
  let recoveryKey: string | undefined
  try {
    if (!(await signed())) {
      if (savedRecoveryKey) {
        await client.crypto.confirmIdentityWithRecoveryKey(savedRecoveryKey)
      } else {
        recoveryKey = await createIdentity(client, account.userId, password)
      }
    }
    return { verified: await signed(), recoveryKey }
  } catch (error) {
    console.warn('[matrix] could not cross-sign this device:', redactMatrixSecrets(error))
    return { verified: false, recoveryKey }
  }
}

const SIGNING_KEYS_UPLOAD = '/_matrix/client/v3/keys/device_signing/upload'

// The server asks for the password again before it replaces an identity that an earlier link left
// on the account. The SDK's createIdentity() cannot answer that, so its one upload is retried here.
async function createIdentity(
  client: MatrixClient,
  userId: string,
  password: string | undefined
): Promise<string> {
  const plain = client.doRequest
  client.doRequest = async (method, endpoint, qs, body, ...rest) => {
    if (endpoint !== SIGNING_KEYS_UPLOAD || !password) {
      return plain.call(client, method, endpoint, qs, body, ...rest)
    }
    let session: unknown
    const upload = (payload: unknown): Promise<unknown> =>
      plain.call(client, method, endpoint, qs, payload, undefined, false, undefined, false, {
        // The SDK drops the body of a 401, which is where the server names the session to answer.
        errorHandler: (_response, refused: { session?: unknown } | null) => {
          session = refused?.session
          return undefined
        }
      })
    try {
      return await upload(body)
    } catch (error) {
      if (typeof session !== 'string') {
        throw error
      }
      const auth = {
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: userId },
        password,
        session
      }
      return upload({ ...body, auth })
    }
  }
  try {
    return await client.crypto.createIdentity()
  } finally {
    client.doRequest = plain
  }
}
