// An agent's two-way prompt as a Matrix text question, answered by replying "1 CODE" or "2 CODE".
import { randomBytes } from 'node:crypto'
import type { ConnectorPrompt } from '../../shared/connector-prompt-contract'

export type MatrixPendingChoice = {
  code: string
  promptId: string
  optionIds: [string, string]
  expires: number
}

export function matrixChoiceFor(
  prompt: ConnectorPrompt
): { code: string; text: string; optionIds: [string, string] } | null {
  if (
    prompt.raisedBy !== 'conversation' ||
    prompt.kind === 'unsupported' ||
    prompt.options.length !== 2
  ) {
    return null
  }
  const code = randomBytes(3).toString('hex').toUpperCase()
  const question =
    prompt.kind === 'approval' ? prompt.summary || `Approve ${prompt.tool}?` : prompt.question
  return {
    code,
    optionIds: [prompt.options[0].id, prompt.options[1].id],
    text: `${question}\nReply 1 ${code} for ${prompt.options[0].label} or 2 ${code} for ${prompt.options[1].label}.`
  }
}
