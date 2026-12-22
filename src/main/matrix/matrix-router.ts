// Decides what one Matrix room message is: an instruction, labelled context, a notice, or nothing.
import type { BotMember } from '../../shared/bot-types'
import type { ConnectorContextItem } from '../../shared/connectors/connector-cloud-contract'
import {
  LocalConnectorAdmission,
  localConnectorContextItem,
  NOTICE_COOLDOWN_MS,
  type ChatBot
} from '../local-connectors/admission'
import { localSenderRole, type SenderRole } from '../local-connectors/sender-role'
import { stripMatrixMention, stripReplyFallback } from './matrix-addressing'
import type { MatrixAccount } from './matrix-credential-store'

/** Instructions sent while Orca was not listening are run only this long after they were sent. */
export const MATRIX_MAX_AGE_MS = 30 * 60 * 1000
const MAX_CONTEXT_LINES = 20
const MAX_CONTEXT_CHARS = 2000

export type MatrixInboundMessage = {
  roomId: string
  eventId: string
  /** The sender as the homeserver reports it. */
  sender: string
  /** origin_server_ts, epoch ms. */
  sentAt: number
  /** verified: decrypted, from a device its owner cross-signed, with no identity warning. */
  trust: 'verified' | 'unverified' | 'plain'
  msgtype: string
  body: string
  isEdit: boolean
  mentionsBot: boolean
  /** Joined and invited members, the bot included. */
  memberCount: number
  botDisplayName?: string
}

export type MatrixRouteDecision =
  | { kind: 'ignore' }
  | { kind: 'notice'; text: string; unsent: () => void }
  | {
      kind: 'message'
      text: string
      role: SenderRole
      isDm: boolean
      context: ConnectorContextItem[]
    }

const IGNORE: MatrixRouteDecision = { kind: 'ignore' }
export const MATRIX_UNVERIFIED_NOTICE =
  "I can't verify the device this was sent from, so I ignored it. Verify that session in Element and send it again."
export const MATRIX_UNDECRYPTABLE_NOTICE =
  "I couldn't decrypt a message here. Please send it again."
export const MATRIX_PLAINTEXT_NOTICE =
  'This room is not encrypted. I only answer in encrypted rooms.'

/** The Matrix people who may ask, in the shape the shared admission reads. Never a group entry:
 *  being in a room grants nothing. */
export function matrixMembers(account: MatrixAccount): BotMember[] {
  return account.allowedUserIds.map((id) => ({
    id,
    name: id,
    source: 'matrix',
    workspaceId: account.accountId
  }))
}

export class MatrixRouter {
  private readonly admission: LocalConnectorAdmission
  private readonly recent = new Map<string, { userId: string; text: string; verified: boolean }[]>()
  private readonly noticeSentAt = new Map<string, number>()

  constructor(private readonly deps: { now?: () => number } = {}) {
    this.admission = new LocalConnectorAdmission('matrix', { now: deps.now })
  }

  clearAccount(accountId: string): void {
    this.admission.clearAccount(accountId)
    for (const map of [this.recent, this.noticeSentAt]) {
      for (const key of map.keys()) {
        if (key.startsWith(`${accountId}:`)) {
          map.delete(key)
        }
      }
    }
  }

  route(
    account: MatrixAccount,
    bot: Pick<ChatBot, 'name' | 'paused'>,
    msg: MatrixInboundMessage
  ): MatrixRouteDecision {
    const now = this.deps.now?.() ?? Date.now()
    if (
      msg.sender === account.userId ||
      msg.msgtype !== 'm.text' ||
      msg.isEdit ||
      // Nothing from before the link, and nothing stale: an old instruction is never run late.
      msg.sentAt < account.linkedAt ||
      now - msg.sentAt > MATRIX_MAX_AGE_MS
    ) {
      return IGNORE
    }
    const members = matrixMembers(account)
    const listed = localSenderRole(
      { members },
      'matrix',
      account.accountId,
      account.ownerUserId,
      msg.sender
    )
    const isDm = msg.memberCount <= 2
    const roomKey = `${account.accountId}:${msg.roomId}`
    const text = stripReplyFallback(msg.body).trim()
    if (msg.trust !== 'verified') {
      // An unverified or unencrypted message is a stranger's, whoever it claims to be from.
      if (!isDm) {
        this.remember(roomKey, msg.sender, text, bot.paused, false)
      }
      return listed && !bot.paused && (isDm || msg.mentionsBot)
        ? this.onceAnHour(
            `${roomKey}:${msg.sender}:${msg.trust}`,
            msg.trust === 'plain' ? MATRIX_PLAINTEXT_NOTICE : MATRIX_UNVERIFIED_NOTICE,
            now
          )
        : IGNORE
    }
    const decision = this.admission.evaluate(
      { ...bot, members },
      account.ownerUserId,
      {
        accountId: account.accountId,
        place: { kind: isDm ? 'dm' : 'group', chatId: msg.roomId },
        author: { id: msg.sender },
        text,
        hasContent: Boolean(text),
        mentioned: msg.mentionsBot,
        botSenderId: account.userId
      },
      now
    )
    if (decision.kind === 'notice') {
      return { kind: 'notice', text: decision.text, unsent: decision.releaseNotice }
    }
    if (decision.kind !== 'admit') {
      if (!isDm) {
        this.remember(roomKey, msg.sender, text, bot.paused, true)
      }
      return IGNORE
    }
    const request = isDm ? text : stripMatrixMention(text, account.userId, msg.botDisplayName)
    if (!request) {
      return IGNORE
    }
    const earlier = isDm ? [] : (this.recent.get(roomKey) ?? [])
    this.recent.delete(roomKey)
    return {
      kind: 'message',
      text: request,
      role: decision.role,
      isDm,
      // Each earlier line is labelled by its writer's own standing: others can never instruct.
      context: earlier.map((line) =>
        localConnectorContextItem(
          line,
          line.verified
            ? localSenderRole(
                { members },
                'matrix',
                account.accountId,
                account.ownerUserId,
                line.userId
              )
            : null
        )
      )
    }
  }

  /** An allowed person's message the bot holds no key for: say so, at most once an hour per room. */
  undecryptable(
    account: MatrixAccount,
    msg: Pick<MatrixInboundMessage, 'roomId' | 'sender' | 'sentAt'>
  ): MatrixRouteDecision {
    const now = this.deps.now?.() ?? Date.now()
    const listed = localSenderRole(
      { members: matrixMembers(account) },
      'matrix',
      account.accountId,
      account.ownerUserId,
      msg.sender
    )
    return listed && msg.sentAt >= account.linkedAt && now - msg.sentAt <= MATRIX_MAX_AGE_MS
      ? this.onceAnHour(
          `${account.accountId}:${msg.roomId}:undecryptable`,
          MATRIX_UNDECRYPTABLE_NOTICE,
          now
        )
      : IGNORE
  }

  private remember(
    roomKey: string,
    userId: string,
    text: string,
    paused: boolean,
    verified: boolean
  ): void {
    // A paused bot keeps nothing, so no paused message reaches a later request's context.
    if (!text || paused) {
      return
    }
    const lines = this.recent.get(roomKey) ?? []
    lines.push({ userId, text: text.slice(0, MAX_CONTEXT_CHARS), verified })
    this.recent.set(roomKey, lines.slice(-MAX_CONTEXT_LINES))
  }

  private onceAnHour(key: string, text: string, now: number): MatrixRouteDecision {
    if ((this.noticeSentAt.get(key) ?? -Infinity) + NOTICE_COOLDOWN_MS > now) {
      return IGNORE
    }
    this.noticeSentAt.set(key, now)
    return {
      kind: 'notice',
      text,
      unsent: () => {
        if (this.noticeSentAt.get(key) === now) {
          this.noticeSentAt.delete(key)
        }
      }
    }
  }
}
