// Hands admitted Matrix messages to the bot's conversation and posts its prompts and replies back.
import type { Bot } from '../../shared/bot-types'
import type { ConnectorPrompt } from '../../shared/connector-prompt-contract'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import type { ConversationWatchListener } from '../external-conversations/external-conversation-events'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { asLocalBridge } from '../external-conversations/external-conversation-watch-audiences'
import { deliverLocalMessage } from '../external-conversations/local-connector-admission'
import {
  drainLocalReplies,
  localReplyText
} from '../external-conversations/local-connector-replies'
import {
  matrixExternalId,
  matrixLocalpart,
  matrixReplyAccount,
  parseMatrixExternalId
} from './matrix-addressing'
import type { MatrixAccountClient } from './matrix-client'
import { redactMatrixSecrets } from './matrix-login'
import type { MatrixAccount } from './matrix-credential-store'
import { clipMatrixText, markdownToMatrixHtml } from './matrix-format'
import { matrixChoiceFor, type MatrixPendingChoice } from './matrix-prompts'
import type { MatrixInboundMessage, MatrixRouter } from './matrix-router'
import type { MatrixStateStore } from './matrix-state-store'

const PROMPT_OPEN_MS = 5 * 60 * 1000
const RETRY_MS = 30_000
const SOURCE = 'matrix' as const

export type MatrixBridgeDeps = {
  /** The seam once bots are ready; waits for them rather than dropping a message. */
  seam: () => Promise<ExternalConversationSeam | null>
  host: () => ExternalConversationHost
  journal: () => ConnectorReplyJournal | null
  router: MatrixRouter
  stateStore: MatrixStateStore
  getAccount: (accountId: string) => MatrixAccount | null
  getClient: (accountId: string) => MatrixAccountClient | null
  getBot: (botId: string) => Bot | null
  listAccountIds: () => string[]
  now?: () => number
}

export class MatrixBridge {
  private readonly pending = new Map<string, MatrixPendingChoice>()
  private readonly draining = new Map<string, Promise<void>>()
  private readonly drainAgain = new Set<string>()
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  private unwatch: (() => void) | null = null

  constructor(private readonly deps: MatrixBridgeDeps) {}

  private now = (): number => this.deps.now?.() ?? Date.now()

  async startWatching(): Promise<void> {
    const seam = this.unwatch ? null : await this.deps.seam()
    if (seam && !this.unwatch) {
      this.unwatch = seam.watch(asLocalBridge(this.deps.host()), this.onSeamEvent)
    }
  }

  stop(): void {
    this.unwatch?.()
    this.unwatch = null
    this.pending.clear()
    this.retries.forEach((timer) => clearTimeout(timer))
    this.retries.clear()
  }

  clearAccount(accountId: string): void {
    for (const key of this.pending.keys()) {
      if (key.startsWith(`${accountId}:`)) {
        this.pending.delete(key)
      }
    }
  }

  async handleUndecryptable(
    account: MatrixAccount,
    msg: Pick<MatrixInboundMessage, 'roomId' | 'sender' | 'sentAt' | 'eventId'>
  ): Promise<void> {
    const decision = this.deps.router.undecryptable(account, msg)
    if (decision.kind === 'notice') {
      await this.notice(account, msg.roomId, msg.eventId, decision)
    }
  }

  async handleInbound(account: MatrixAccount, msg: MatrixInboundMessage): Promise<void> {
    const bot = this.deps.getBot(account.botId)
    const client = this.deps.getClient(account.accountId)
    if (!bot || !client) {
      return
    }
    const decision = this.deps.router.route(account, bot, msg)
    if (decision.kind === 'ignore') {
      return
    }
    // Claimed on disk before anything runs, so a repeated sync or a restart never runs it twice.
    if (!(await this.deps.stateStore.claim(account.accountId, msg.eventId, this.now()))) {
      if (decision.kind === 'notice') {
        decision.unsent()
      }
      return
    }
    if (decision.kind === 'notice') {
      await this.notice(account, msg.roomId, msg.eventId, decision)
      return
    }
    const seam = await this.deps.seam()
    if (!seam) {
      console.warn('[matrix] bots are not ready; dropped a message')
      return
    }
    await this.startWatching()
    const externalId = matrixExternalId(account.accountId, msg.roomId)
    const key = { source: SOURCE, externalId }
    const host = this.deps.host()
    const control = /^([12]) ([A-F0-9]{6})$/i.exec(decision.text)
    const open = this.pending.get(externalId)
    if (control) {
      // An answer counts only for the open prompt's own code, from someone who may ask.
      if (open && open.expires > this.now() && open.code === control[2].toUpperCase()) {
        const result = await seam.answer(
          host,
          key,
          open.promptId,
          open.optionIds[Number(control[1]) - 1]
        )
        if (result.outcome !== 'refused' && this.pending.get(externalId) === open) {
          this.pending.delete(externalId)
        }
      }
      return
    }
    if (/^stop$/i.test(decision.text)) {
      if (seam.linkedChat(key, bot.id)) {
        await seam.cancel(host, key, msg.eventId)
      }
      return
    }
    const result = await deliverLocalMessage(seam, host, key, msg.eventId, {
      agent: bot.agent,
      target: { kind: 'bot', botId: bot.id },
      prompt: decision.text,
      asker: {
        userId: msg.sender,
        name: matrixLocalpart(msg.sender),
        role: decision.role,
        place: {
          kind: decision.isDm ? 'direct_message' : 'group_message',
          id: msg.roomId.slice(0, 256)
        },
        text: decision.text,
        context: decision.context
      },
      reply: { account: matrixReplyAccount(account.accountId) }
    })
    if (result.outcome !== 'accepted') {
      console.warn('[matrix] the bot did not take a message:', result.outcome)
      return
    }
    void client.react(msg.roomId, msg.eventId, '👀').catch(() => undefined)
    void client.setTyping(msg.roomId, true)
  }

  drain = (onlyAccountId?: string): Promise<void> =>
    Promise.all(
      (onlyAccountId ? [onlyAccountId] : this.deps.listAccountIds()).map((id) =>
        this.drainAccount(id)
      )
    ).then(() => undefined)

  private async notice(
    account: MatrixAccount,
    roomId: string,
    eventId: string,
    decision: { text: string; unsent: () => void }
  ): Promise<void> {
    try {
      const client = this.deps.getClient(account.accountId)
      if (!client) {
        throw new Error('matrix_not_connected')
      }
      await client.sendText(roomId, decision.text, null, `notice:${eventId}`)
    } catch {
      decision.unsent()
    }
  }

  private onSeamEvent: ConversationWatchListener = (event) => {
    const items = event.kind === 'snapshot' ? event.conversations : [event]
    for (const item of items) {
      if (item.conversation.source !== SOURCE) {
        continue
      }
      const { externalId } = item.conversation
      const target = parseMatrixExternalId(externalId)
      if (!target) {
        continue
      }
      if ('kind' in item && (item.kind === 'unlinked' || item.kind === 'turn-ended')) {
        this.pending.delete(externalId)
        if (item.kind === 'turn-ended') {
          void this.deps.getClient(target.accountId)?.setTyping(target.roomId, false)
          void this.drain(target.accountId).catch(() => undefined)
        }
      }
      if (!('prompt' in item)) {
        continue
      }
      if (!item.prompt || ('answered' in item && item.answered)) {
        this.pending.delete(externalId)
      } else if (this.pending.get(externalId)?.promptId !== item.prompt.promptId) {
        this.postPrompt(target, externalId, item.prompt)
      }
    }
  }

  private postPrompt(
    target: { accountId: string; roomId: string },
    externalId: string,
    prompt: ConnectorPrompt
  ): void {
    const choice = matrixChoiceFor(prompt)
    const client = this.deps.getClient(target.accountId)
    if (!choice || !client) {
      this.pending.delete(externalId)
      return
    }
    this.pending.set(externalId, {
      code: choice.code,
      promptId: prompt.promptId,
      optionIds: choice.optionIds,
      expires: this.now() + PROMPT_OPEN_MS
    })
    void client
      .sendText(target.roomId, choice.text, null, `prompt:${prompt.promptId}:${choice.code}`)
      .catch((error: unknown) =>
        console.warn('[matrix] could not post a prompt:', redactMatrixSecrets(error))
      )
  }

  // A reply that could not be posted stays owed; try again shortly instead of waiting for the next turn.
  private retryLater(accountId: string): void {
    if (this.retries.has(accountId)) {
      return
    }
    const timer = setTimeout(() => {
      this.retries.delete(accountId)
      void this.drain(accountId).catch(() => undefined)
    }, RETRY_MS)
    timer.unref?.()
    this.retries.set(accountId, timer)
  }

  private drainAccount(accountId: string): Promise<void> {
    const running = this.draining.get(accountId)
    if (running) {
      // A reply filled after that drain's read is not left owed.
      this.drainAgain.add(accountId)
      return running
    }
    const run = (async () => {
      try {
        do {
          this.drainAgain.delete(accountId)
          await this.drainOnce(accountId)
        } while (this.drainAgain.has(accountId))
      } finally {
        this.draining.delete(accountId)
        this.drainAgain.delete(accountId)
      }
    })()
    this.draining.set(accountId, run)
    return run
  }

  private async drainOnce(accountId: string): Promise<void> {
    const journal = this.deps.journal()
    const account = this.deps.getAccount(accountId)
    const client = this.deps.getClient(accountId)
    const bot = account ? this.deps.getBot(account.botId) : null
    if (!journal || !account || !client || !bot || bot.paused) {
      return
    }
    const replyAccount = matrixReplyAccount(accountId)
    let after: string | null = null
    do {
      const page = await journal.readOwed(replyAccount, after, 50)
      after = page.length === 50 ? page[49].deliveryId : null
      await drainLocalReplies(
        journal,
        replyAccount,
        SOURCE,
        page,
        async (row) => {
          const target = parseMatrixExternalId(row.conversation.externalId)
          const text = localReplyText(row.fill, bot.name)
          // A row for another account's room or with nothing to say is settled without a post.
          if (!target || target.accountId !== accountId || text === null) {
            return true
          }
          const body = clipMatrixText(text)
          await client.sendText(
            target.roomId,
            body,
            markdownToMatrixHtml(body),
            `answer:${row.deliveryId}`
          )
          void client.setTyping(target.roomId, false)
          return true
        },
        (error) => {
          console.warn('[matrix] could not post a reply:', redactMatrixSecrets(error))
          this.retryLater(accountId)
        }
      )
    } while (after)
  }
}
