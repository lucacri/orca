import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  _resetSecretStoreForTests,
  setSecretStore,
  type SecretStore
} from '../../shared/secure-storage/secret-store'
import { MatrixCredentialStore, type MatrixAccount } from './matrix-credential-store'
import { MatrixStateStore } from './matrix-state-store'

const account: MatrixAccount = {
  accountId: 'a1b2c3d4e5f6',
  botId: 'bot-1',
  homeserverUrl: 'https://matrix.example.org',
  userId: '@homeybot:example.org',
  deviceId: 'DEVICE',
  accessToken: 'syt_SECRET_TOKEN_VALUE',
  cryptoPassphrase: 'PASSPHRASE_'.repeat(4),
  recoveryKey: 'EsTc RECOVERY KEY',
  ownerUserId: '@luca:example.org',
  allowedUserIds: [],
  linkedAt: 1
}

// Reversible stand-in for the OS keychain: enough to prove the file is not the plain JSON.
const sealingStore = (available: boolean): SecretStore => ({
  isEncryptionAvailable: () => available,
  encryptString: (text) => Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a)),
  decryptString: (cipher) => Buffer.from(cipher.map((byte) => byte ^ 0x5a)).toString('utf8'),
  describeProtectionGap: () => (available ? null : 'no keychain'),
  describeSealing: () =>
    available ? { kind: 'os-keychain' } : { kind: 'none', reason: 'no keychain' }
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'matrix-store-'))
})
afterEach(async () => {
  _resetSecretStoreForTests()
  await rm(dir, { recursive: true, force: true })
})

describe('MatrixCredentialStore', () => {
  it('round-trips accounts and keeps every secret out of the file in clear', async () => {
    setSecretStore(sealingStore(true))
    const path = join(dir, 'accounts.enc')
    const store = new MatrixCredentialStore(path)
    expect(await store.list()).toEqual([])
    await store.save(account)
    await store.update(account.accountId, { allowedUserIds: ['@friend:example.org'] })
    expect(await new MatrixCredentialStore(path).list()).toEqual([
      { ...account, allowedUserIds: ['@friend:example.org'] }
    ])
    const onDisk = await readFile(path, 'utf8')
    for (const secret of [account.accessToken, account.cryptoPassphrase, account.recoveryKey!]) {
      expect(onDisk).not.toContain(secret)
    }
    await store.delete(account.accountId)
    expect(await store.list()).toEqual([])
  })

  it('refuses to write when the keychain is unavailable, instead of falling back to plaintext', async () => {
    setSecretStore(sealingStore(false))
    const path = join(dir, 'accounts.enc')
    await expect(new MatrixCredentialStore(path).save(account)).rejects.toThrow()
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports a file it cannot unseal as unreadable credentials', async () => {
    setSecretStore(sealingStore(true))
    const path = join(dir, 'accounts.enc')
    await new MatrixCredentialStore(path).save(account)
    setSecretStore({ ...sealingStore(true), decryptString: () => 'not json' })
    await expect(new MatrixCredentialStore(path).list()).rejects.toMatchObject({
      name: 'CredentialDecryptionError'
    })
  })
})

describe('MatrixStateStore', () => {
  it('claims an event once, across restarts, and per account', async () => {
    const path = join(dir, 'state.json')
    const store = new MatrixStateStore(path)
    expect(await store.claim('acct', '$one', 1000)).toBe(true)
    expect(await store.claim('acct', '$one', 2000)).toBe(false)
    const reopened = new MatrixStateStore(path)
    expect(await reopened.claim('acct', '$one', 3000)).toBe(false)
    expect(await reopened.claim('other', '$one', 3000)).toBe(true)
    await reopened.purge('acct')
    expect(await new MatrixStateStore(path).claim('acct', '$one', 4000)).toBe(true)
  })
})
