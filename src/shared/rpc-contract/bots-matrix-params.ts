import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

const Id = () => z.string().min(1).max(256)
const UserId = () => z.string().trim().min(1).max(128)

/** Fork-only Matrix connector setup. `connect` carries the bot account's password once: it goes
 *  only to the homeserver the owner typed and is never stored. */
export const BotMatrixSetup = lazyZodSchema(() =>
  z.discriminatedUnion('action', [
    z.object({ action: z.literal('state') }),
    z.object({
      action: z.literal('connect'),
      botId: Id(),
      homeserverUrl: z.string().trim().min(1).max(2048),
      user: z.string().trim().min(1).max(256),
      password: z.string().min(1).max(1024),
      ownerUserId: UserId()
    }),
    z.object({ action: z.literal('disconnect'), accountId: Id() }),
    z.object({ action: z.literal('retry'), accountId: Id() }),
    z.object({
      action: z.literal('setAllowed'),
      accountId: Id(),
      userIds: z.array(UserId()).max(50)
    })
  ])
)
