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

/** Cross-signs this device, creating the account's identity on first use. Returns the recovery
 *  key only when it made one. Never throws: an unsigned device still syncs. */
export async function ensureMatrixIdentity(
  client: MatrixClient,
  savedRecoveryKey: string | undefined
): Promise<{ verified: boolean; recoveryKey?: string }> {
  const engine = cryptoEngine(client)
  if (!engine) {
    throw new Error('matrix_crypto_unavailable')
  }
  const { machine } = engine
  const signed = async (): Promise<boolean> => {
    // Our own keys as the server now has them, or a fresh signature is not seen yet.
    await machine.updateTrackedUsers([machine.userId])
    await engine.run()
    return Boolean(
      (await machine.getDevice(machine.userId, machine.deviceId))?.isCrossSignedByOwner()
    )
  }
  let recoveryKey: string | undefined
  try {
    if (!(await signed())) {
      if (savedRecoveryKey) {
        await client.crypto.confirmIdentityWithRecoveryKey(savedRecoveryKey)
      } else {
        recoveryKey = await client.crypto.createIdentity()
      }
    }
    return { verified: await signed(), recoveryKey }
  } catch (error) {
    console.warn('[matrix] could not cross-sign this device:', redactMatrixSecrets(error))
    return { verified: false, recoveryKey }
  }
}
