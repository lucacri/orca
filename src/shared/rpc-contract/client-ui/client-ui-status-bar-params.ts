import * as z from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { salvagingArray } from '../../validation/zod-salvage'

export const StatusBarItem = lazyZodSchema(() =>
  z.enum([
    'claude',
    'codex',
    'gemini',
    'antigravity',
    'opencode-go',
    'kimi',
    'minimax',
    'grok',
    'cursor',
    'copilot',
    'zcode',
    'muse',
    'deepseek',
    'ssh',
    'resource-usage',
    'ports',
    'git-blame',
    'ccflare'
  ])
)

const StatusBarUsageFormat = lazyZodSchema(() =>
  z.object({
    template: z.string(),
    byProvider: z
      .object({
        claude: z.string().optional(),
        codex: z.string().optional(),
        gemini: z.string().optional(),
        'opencode-go': z.string().optional(),
        kimi: z.string().optional(),
        minimax: z.string().optional(),
        grok: z.string().optional(),
        antigravity: z.string().optional(),
        cursor: z.string().optional(),
        copilot: z.string().optional(),
        zcode: z.string().optional(),
        muse: z.string().optional(),
        deepseek: z.string().optional()
      })
      .optional()
  })
)

const OptionalBoolean = lazyZodSchema(() => z.boolean().optional())

export const ClientUiStatusBarFields = {
  // Why salvage: drop ids this host doesn't know instead of rejecting the whole list (remote-wire-compatibility Rule 4).
  statusBarItems: lazyZodSchema(() => salvagingArray(StatusBarItem).optional()),
  _portsStatusBarDefaultAdded: OptionalBoolean,
  _kimiStatusBarDefaultAdded: OptionalBoolean,
  _minimaxStatusBarDefaultAdded: OptionalBoolean,
  // Legacy flag from before PR #50137; older clients still send it.
  _antigravityStatusBarDefaultAdded: OptionalBoolean,
  _antigravityStatusBarDefaultRestored: OptionalBoolean,
  _grokStatusBarDefaultAdded: OptionalBoolean,
  _cursorStatusBarDefaultAdded: OptionalBoolean,
  _copilotStatusBarDefaultAdded: OptionalBoolean,
  _zcodeStatusBarDefaultAdded: OptionalBoolean,
  _museStatusBarDefaultAdded: OptionalBoolean,
  _deepseekStatusBarDefaultAdded: OptionalBoolean,
  _gitBlameStatusBarDefaultAdded: OptionalBoolean,
  statusBarVisible: OptionalBoolean,
  usagePercentageDisplay: lazyZodSchema(() => z.enum(['used', 'remaining']).optional()),
  statusBarUsageMode: lazyZodSchema(() => z.enum(['verbose', 'compact']).optional()),
  statusBarUsageFormat: lazyZodSchema(() => StatusBarUsageFormat.optional())
}
