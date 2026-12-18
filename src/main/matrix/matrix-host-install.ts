// Lazy installer for the Matrix host: loads no SDK and opens no file until an account is linked or setup starts.
import {
  installLocalConnectorHost,
  type InstalledLocalConnectorHost
} from '../connector-cloud/local-connector-host-lifecycle'
import { defaultMatrixCredentialStorePath } from './matrix-credential-store'
import type { MatrixHostService, MatrixHostServiceDeps } from './matrix-host-service'
import { matrixConnectorOn } from './matrix-switch'
export type { MatrixHostService } from './matrix-host-service'

export type InstalledMatrixHost = InstalledLocalConnectorHost<MatrixHostService>

/** This process's Matrix host, kept here rather than on the runtime so upstream's classes stay untouched. */
export const matrixHostSlot: {
  host: MatrixHostService | null
  lifecycle: Omit<InstalledMatrixHost, 'stop'> | null
} = { host: null, lifecycle: null }

/** A deleted bot's Matrix account goes with it: the device is logged out and its keys removed. */
export function forgetMatrixBot(botId: string): void {
  void matrixHostSlot.lifecycle
    ?.startIfConfigured()
    .then((host) => host?.forgetBot(botId))
    .catch(() => undefined)
}

export function installMatrixHost(options: {
  deps: MatrixHostServiceDeps
  onInstance: (service: MatrixHostService | null) => void
}): InstalledMatrixHost {
  const isEnabled = options.deps.isEnabled ?? matrixConnectorOn
  const credentialFilePath = () =>
    options.deps.credentialStore?.path ??
    defaultMatrixCredentialStorePath(options.deps.userDataPath)
  return installLocalConnectorHost({
    tag: 'matrix',
    isEnabled,
    // The link lives in the accounts file, not on the bot record, so the lifecycle's own check of
    // that file decides whether there is anything to start.
    hasConfiguredRecords: () => false,
    credentialFilePath,
    createService: async () => {
      const { MatrixHostService: Service } = await import('./matrix-host-service')
      return new Service({ ...options.deps, isEnabled })
    },
    onInstance: options.onInstance,
    onStateChanged: options.deps.onStateChanged
  })
}
