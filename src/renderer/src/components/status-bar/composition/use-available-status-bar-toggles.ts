import { isWebClientLocation } from '../../../app-shell/platform/web-client-location'
import { isPairedWebClientWindow } from '../../../app-shell/chrome/desktop-window-chrome'
import { useAppStoreFields, useAppStoreKey } from '@/store/use-app-store-keys'
import { isRuntimeHostContactRevoked } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { StatusBarItem } from '../../../../../shared/ui-chrome/ui-chrome-types'
import {
  isAntigravityStatusBarItemAvailable,
  isStatusBarItemAvailable,
  isZcodeStatusBarItemAvailable
} from './status-bar-agent-gating'

/** Keep CLI toggles visible until detection proves their agent missing; remote hosts have their own PATH. */
export function useAvailableStatusBarToggles<T extends { id: StatusBarItem }>(
  toggles: readonly T[]
): T[] {
  const detectedAgentIds = useAppStoreKey('detectedAgentIds')
  const antigravity = useAppStoreKey('rateLimits', (rateLimits) => rateLimits.antigravity)
  const antigravityTarget = useAppStoreKey(
    'rateLimits',
    (rateLimits) => rateLimits.antigravityTarget
  )
  const hasAntigravityAccounts = useAppStoreKey(
    'rateLimits',
    (rateLimits) => (rateLimits.antigravityAccounts?.length ?? 0) > 0
  )
  const zcodePlanApiKeyConfigured = useAppStoreKey(
    'rateLimits',
    (rateLimits) => rateLimits.zcodePlanApiKeyConfigured
  )
  const webClient = isWebClientLocation()
  const hasRemoteEnvironments = useAppStoreFields(
    ['runtimeEnvironments', 'runtimeStatusByEnvironmentId'],
    (s) =>
      !webClient &&
      (s.runtimeEnvironments ?? []).some(
        (env) => !isRuntimeHostContactRevoked(s.runtimeStatusByEnvironmentId?.get(env.id))
      )
  )
  const effectiveDetectedAgentIds = hasRemoteEnvironments ? null : detectedAgentIds
  return toggles.filter((t) => {
    // Why: ccflare is fetched by the desktop main process; a paired web client never renders it.
    if (t.id === 'ccflare' && isPairedWebClientWindow()) {
      return false
    }
    if (t.id === 'antigravity') {
      return isAntigravityStatusBarItemAvailable(
        effectiveDetectedAgentIds,
        antigravity,
        antigravityTarget,
        hasAntigravityAccounts
      )
    }
    if (t.id === 'zcode') {
      return isZcodeStatusBarItemAvailable(effectiveDetectedAgentIds, zcodePlanApiKeyConfigured)
    }
    return isStatusBarItemAvailable(t.id, effectiveDetectedAgentIds)
  })
}
