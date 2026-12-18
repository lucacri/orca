import { markdownToTelegramHtml } from '../telegram/telegram-format'

const MAX_REPLY_CHARS = 16_000

export function clipMatrixText(text: string): string {
  return text.length > MAX_REPLY_CHARS
    ? `${text.slice(0, MAX_REPLY_CHARS)}… Open Orca for the rest.`
    : text
}

/** Telegram's HTML subset (b, i, s, code, pre, a, blockquote) is valid Matrix HTML; only line breaks differ. */
export function markdownToMatrixHtml(markdown: string): string {
  return markdownToTelegramHtml(markdown)
    .split(/(<pre>[\s\S]*?<\/pre>)/)
    .map((part, index) => (index % 2 ? part : part.replace(/\n/g, '<br>')))
    .join('')
}
