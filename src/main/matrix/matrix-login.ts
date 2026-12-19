// Password login and log hygiene for the Matrix connector. Tokens and passphrases registered here
// are cut out of anything the connector logs.
import { inspect } from 'node:util'
import { LogService, MatrixAuth } from '@vector-im/matrix-bot-sdk'
import type { BotMatrixError } from '../../shared/connector-bot-matrix-contract'
import type { MatrixAccount } from './matrix-credential-store'

export type MatrixLogin = Pick<
  MatrixAccount,
  'homeserverUrl' | 'userId' | 'deviceId' | 'accessToken'
>

export class MatrixConnectError extends Error {
  constructor(readonly code: BotMatrixError) {
    super(code)
  }
}

export const matrixSecrets = new Set<string>()
const secrets = matrixSecrets
/** An error as loggable text, with every known token and passphrase cut out. */
export const redactMatrixSecrets = (value: unknown): string => {
  let text =
    value instanceof Error
      ? `${value.name}: ${value.message}`
      : typeof value === 'object'
        ? inspect(value, { depth: 2 })
        : String(value)
  for (const secret of secrets) {
    text = text.split(secret).join('[redacted]')
  }
  return text.slice(0, 500)
}
let logsQuieted = false
export function quietSdkLogs(): void {
  if (logsQuieted) {
    return
  }
  logsQuieted = true
  const warn = (module: string, ...parts: unknown[]): void =>
    console.warn(`[matrix] ${module}`, ...parts.map(redactMatrixSecrets))
  // The SDK logs device ids and sync tokens at info; only problems are worth keeping, redacted.
  LogService.setLogger({ info() {}, debug() {}, trace() {}, warn, error: warn })
}

export function normalizeHomeserverUrl(input: string): string {
  const url = new URL(input.trim())
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('homeserver_url_invalid')
  }
  return url.origin
}

/** Logs in once with the bot's password. The password is not kept anywhere. */
export async function matrixPasswordLogin(
  homeserverUrl: string,
  user: string,
  password: string,
  deviceName: string
): Promise<MatrixLogin> {
  quietSdkLogs()
  secrets.add(password)
  try {
    const base = normalizeHomeserverUrl(homeserverUrl)
    const client = await new MatrixAuth(base).passwordLogin(user, password, deviceName)
    secrets.add(client.accessToken)
    const who = await client.getWhoAmI()
    if (!who.device_id) {
      throw new Error('login_without_device')
    }
    // The server's own base URL is not followed: only the origin the owner typed is trusted.
    return {
      homeserverUrl: base,
      userId: who.user_id,
      deviceId: who.device_id,
      accessToken: client.accessToken
    }
  } finally {
    secrets.delete(password)
  }
}
