// Conversation ids, reply accounts and mention handling for the Matrix connector.
const ACCOUNT_ID = /^[a-f0-9]{12}$/
export const MATRIX_USER_ID = /^@[^\s:@]+:[^\s:@]+(?::\d+)?$/

export const isMatrixUserId = (value: string): boolean =>
  value.length <= 128 && MATRIX_USER_ID.test(value)

/** One conversation per room. The account id leads because Orca reads the first segment as the workspace. */
export const matrixExternalId = (accountId: string, roomId: string): string =>
  `${accountId}:${roomId}`

export function parseMatrixExternalId(
  externalId: string
): { accountId: string; roomId: string } | null {
  const cut = externalId.indexOf(':')
  const accountId = externalId.slice(0, cut)
  const roomId = externalId.slice(cut + 1)
  return cut > 0 && ACCOUNT_ID.test(accountId) && roomId.startsWith('!')
    ? { accountId, roomId }
    : null
}

export const matrixReplyAccount = (accountId: string): string => `matrix:${accountId}`

export const matrixLocalpart = (userId: string): string => userId.slice(1).split(':')[0]

type MessageContent = {
  body?: unknown
  formatted_body?: unknown
  'm.mentions'?: { user_ids?: unknown }
}

/** Whether a message names the bot: the intentional-mentions list, or its id in the text for older clients. */
export function mentionsMatrixUser(content: MessageContent, userId: string): boolean {
  const listed = content['m.mentions']?.user_ids
  if (Array.isArray(listed) && listed.includes(userId)) {
    return true
  }
  const body = typeof content.body === 'string' ? content.body : ''
  const html = typeof content.formatted_body === 'string' ? content.formatted_body : ''
  return body.includes(userId) || html.includes(encodeURIComponent(userId)) || html.includes(userId)
}

/** Drops a leading "Name:" or "@id" address so the agent reads only the request. */
export function stripMatrixMention(text: string, userId: string, displayName?: string): string {
  const names = [userId, `@${matrixLocalpart(userId)}`, matrixLocalpart(userId), displayName]
    .filter((name): name is string => Boolean(name))
    .sort((a, b) => b.length - a.length)
  const lower = text.toLowerCase()
  for (const name of names) {
    if (lower.startsWith(name.toLowerCase())) {
      const rest = text.slice(name.length)
      if (rest === '' || /^[\s:,]/.test(rest)) {
        return rest.replace(/^[\s:,]+/, '')
      }
    }
  }
  return text
}

// A rich reply's body starts with the quoted message; only what follows is the sender's own text.
export function stripReplyFallback(body: string): string {
  if (!body.startsWith('> ')) {
    return body
  }
  const lines = body.split('\n')
  let i = 0
  while (i < lines.length && lines[i].startsWith('> ')) {
    i += 1
  }
  if (i < lines.length && (lines[i] === '' || lines[i] === '\r')) {
    i += 1
  }
  return lines.slice(i).join('\n')
}
