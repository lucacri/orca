// Sealed store of linked Matrix accounts: the link to an Orca bot, who can ask, and the secrets.
// Fails closed: without OS-backed encryption nothing is written (integration-credential-file's
// writer falls back to plaintext, so it is not used here).
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as z from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { connectorStateFolder } from '../bots/core/profile-state-root'
import { inCredentialFileOrder } from '../credentials/credential-file-io'
import { isENOENT } from '../filesystem/local-file-io/filesystem-path-containment'
import {
  sealProjectSecretString,
  unsealProjectSecretString,
  writePrivateSecretStoreFile
} from '../credentials/project-secrets/project-secret-sealing'
import { MATRIX_USER_ID } from './matrix-addressing'

const userId = () => z.string().max(128).regex(MATRIX_USER_ID)

const MatrixAccountSchema = lazyZodSchema(() =>
  z.object({
    accountId: z.string().regex(/^[a-f0-9]{12}$/),
    botId: z.string().min(1),
    homeserverUrl: z.string().url(),
    userId: userId(),
    deviceId: z.string().min(1),
    accessToken: z.string().min(1),
    cryptoPassphrase: z.string().min(32),
    /** Restores the bot's cross-signing identity on a later device; never leaves this file. */
    recoveryKey: z.string().min(1).optional(),
    ownerUserId: userId(),
    allowedUserIds: z.array(userId()).max(50),
    linkedAt: z.number().int().nonnegative()
  })
)
const MatrixAccountsFileSchema = lazyZodSchema(() =>
  z.object({ version: z.literal(1), accounts: z.array(MatrixAccountSchema) })
)

export type MatrixAccount = z.infer<typeof MatrixAccountSchema>

export const matrixStateFolder = (userDataPath?: string): string =>
  connectorStateFolder('matrix', userDataPath)
export const defaultMatrixCredentialStorePath = (userDataPath?: string): string =>
  join(matrixStateFolder(userDataPath), 'accounts.enc')

function unreadable(): Error {
  const error = new Error('Could not decrypt the saved Matrix accounts.')
  // The local connector host reads this name as "credentials unreadable".
  error.name = 'CredentialDecryptionError'
  return error
}

export class MatrixCredentialStore {
  constructor(readonly path: string) {}

  list(): Promise<MatrixAccount[]> {
    return inCredentialFileOrder(this.path, () => this.read())
  }

  save(account: MatrixAccount): Promise<void> {
    return this.edit((accounts) => [
      ...accounts.filter((entry) => entry.accountId !== account.accountId),
      MatrixAccountSchema.parse(account)
    ])
  }

  async update(
    accountId: string,
    patch: Partial<Pick<MatrixAccount, 'allowedUserIds' | 'recoveryKey'>>
  ): Promise<MatrixAccount | null> {
    let updated: MatrixAccount | null = null
    await this.edit((accounts) =>
      accounts.map((entry) => {
        if (entry.accountId !== accountId) {
          return entry
        }
        updated = MatrixAccountSchema.parse({ ...entry, ...patch })
        return updated
      })
    )
    return updated
  }

  delete(accountId: string): Promise<void> {
    return this.edit((accounts) => accounts.filter((entry) => entry.accountId !== accountId))
  }

  private edit(change: (accounts: MatrixAccount[]) => MatrixAccount[]): Promise<void> {
    return inCredentialFileOrder(this.path, async () => {
      const accounts = change(await this.read())
      const sealed = await sealProjectSecretString(JSON.stringify({ version: 1, accounts }))
      await writePrivateSecretStoreFile(this.path, sealed)
    })
  }

  private async read(): Promise<MatrixAccount[]> {
    let sealed: string
    try {
      sealed = await readFile(this.path, 'utf8')
    } catch (error) {
      if (isENOENT(error)) {
        return []
      }
      throw error
    }
    try {
      return MatrixAccountsFileSchema.parse(JSON.parse(unsealProjectSecretString(sealed.trim())))
        .accounts
    } catch {
      throw unreadable()
    }
  }
}
