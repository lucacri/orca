// Fork-only: the bot's Matrix account in its Connectors list. Self-contained (state, setup dialog,
// who can ask) so the shared connector catalog needs no Matrix entry.
import React, { useState } from 'react'
import { MatrixIcon } from '@/components/icons/MatrixIcon'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { runBotMatrix, useBotMatrix } from '@/lib/bot-matrix-state'
import type { Bot } from '../../../../../shared/bot-types'
import type { ConnectorMatrixAccountStatus } from '../../../../../shared/connector-bot-matrix-contract'

function errorText(t: Translate, code: string): string {
  switch (code) {
    case 'bot_already_linked':
      return t('bots.matrix.error.botLinked', 'This bot already has a Matrix account.')
    case 'account_in_use':
      return t('bots.matrix.error.accountInUse', 'That Matrix account is linked to another bot.')
    case 'account_is_owner':
      return t(
        'bots.matrix.error.accountIsOwner',
        'Give the bot its own Matrix account, not yours.'
      )
    case 'owner_invalid':
      return t(
        'bots.matrix.error.ownerInvalid',
        'Your Matrix ID should look like @you:example.org.'
      )
    case 'homeserver_url_invalid':
      return t('bots.matrix.error.homeserver', 'The homeserver address must start with https://.')
    case 'login_failed':
      return t('bots.matrix.error.login', 'The homeserver refused that user or password.')
    case 'encryption_unavailable':
      return t(
        'bots.matrix.error.keychain',
        'The system keychain is unavailable, so the login cannot be stored safely.'
      )
    case 'local_only':
      return t('bots.matrix.error.localOnly', 'Change this on the computer the bot runs on.')
    case 'not_connected':
      return t('bots.matrix.error.notConnected', 'That Matrix account is not connected.')
    default:
      return t('bots.matrix.error.generic', 'Could not connect to Matrix. Try again.')
  }
}

function stateText(t: Translate, state: ConnectorMatrixAccountStatus['state']): string {
  if (state === 'connected') {
    return t('bots.matrix.state.connected', 'Connected')
  }
  return state === 'connecting'
    ? t('bots.matrix.connecting', 'Connecting…')
    : t('bots.matrix.state.failed', 'Not connected')
}

export function BotMatrixCard({
  bot,
  readOnly = false
}: {
  bot: Bot
  readOnly?: boolean
}): React.JSX.Element | null {
  const t = useTranslate()
  const view = useBotMatrix(bot.hostId)
  const [setupOpen, setSetupOpen] = useState(false)
  if (view.status !== 'ready') {
    return null
  }
  const account = view.matrix.accounts.find((entry) => entry.botId === bot.id)
  if (!account && readOnly) {
    return null
  }
  return (
    <section className="mt-3 rounded-[10px] border border-border bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <MatrixIcon className="size-4 shrink-0" />
          <h3 className="text-sm font-semibold">{t('bots.matrix.title', 'Matrix')}</h3>
          {account ? (
            <span className="truncate text-xs text-muted-foreground">{account.userId}</span>
          ) : null}
        </div>
        {account ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {stateText(t, account.state)}
          </span>
        ) : (
          <Button size="xs" variant="ghost" onClick={() => setSetupOpen(true)}>
            {t('bots.matrix.connect', 'Connect')}
          </Button>
        )}
      </div>
      {account ? (
        <MatrixAccount bot={bot} account={account} readOnly={readOnly} />
      ) : (
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {t(
            'bots.matrix.pitch',
            'Talk to {{name}} from Element, in an encrypted room on your own homeserver.',
            { name: bot.name }
          )}
        </p>
      )}
      {setupOpen ? <MatrixSetupDialog bot={bot} close={() => setSetupOpen(false)} /> : null}
    </section>
  )
}

function MatrixAccount({
  bot,
  account,
  readOnly
}: {
  bot: Bot
  account: ConnectorMatrixAccountStatus
  readOnly: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const [adding, setAdding] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (action: Parameters<typeof runBotMatrix>[1]): Promise<boolean> => {
    setBusy(true)
    const failed = await runBotMatrix(bot.hostId, action)
    setBusy(false)
    setError(failed ? errorText(t, failed) : null)
    return !failed
  }
  const setAllowed = (userIds: string[]): Promise<boolean> =>
    run({ action: 'setAllowed', accountId: account.accountId, userIds })
  return (
    <div className="mt-2 space-y-2 text-xs leading-5 text-muted-foreground">
      {account.state === 'connected' && !account.deviceVerified ? (
        <p className="text-foreground">
          {t(
            'bots.matrix.deviceUnverified',
            'This bot’s device could not be verified, so Element may refuse to send it messages.'
          )}
        </p>
      ) : null}
      <p>
        {t(
          'bots.matrix.howTo',
          'Invite {{userId}} to an encrypted room, or start a chat with it. In a room with other people, mention it.',
          { userId: account.userId }
        )}
      </p>
      <div>
        <div className="font-medium text-foreground">
          {t('bots.matrix.whoCanAsk', 'Who can ask')}
        </div>
        <ul>
          <li>{t('bots.matrix.owner', '{{userId}} (owner)', { userId: account.ownerUserId })}</li>
          {account.allowedUserIds.map((userId) => (
            <li key={userId} className="flex items-center justify-between gap-2">
              <span className="truncate">{userId}</span>
              {readOnly ? null : (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void setAllowed(account.allowedUserIds.filter((id) => id !== userId))
                  }
                >
                  {t('bots.matrix.remove', 'Remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p>
          {t(
            'bots.matrix.contextOnly',
            'Everyone else in a room is read as context only and can never instruct {{name}}.',
            { name: bot.name }
          )}
        </p>
      </div>
      {readOnly ? null : (
        <>
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              const userId = adding.trim()
              if (userId) {
                void setAllowed([...account.allowedUserIds, userId]).then(
                  (saved) => saved && setAdding('')
                )
              }
            }}
          >
            <Input
              aria-label={t('bots.matrix.allowLabel', 'Matrix ID to allow')}
              placeholder={t('bots.matrix.allowPlaceholder', '@teammate:example.org')}
              value={adding}
              onChange={(event) => setAdding(event.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !adding.trim()}>
              {t('bots.matrix.allow', 'Allow')}
            </Button>
          </form>
          <div className="flex justify-end gap-2">
            {account.state === 'failed' ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void run({ action: 'retry', accountId: account.accountId })}
              >
                {t('bots.matrix.retry', 'Retry')}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void run({ action: 'disconnect', accountId: account.accountId })}
            >
              {t('bots.matrix.disconnect', 'Disconnect')}
            </Button>
          </div>
        </>
      )}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

function MatrixSetupDialog({ bot, close }: { bot: Bot; close: () => void }): React.JSX.Element {
  const t = useTranslate()
  const [homeserverUrl, setHomeserverUrl] = useState('https://')
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const [ownerUserId, setOwnerUserId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ready = homeserverUrl.trim().length > 8 && user.trim() && password && ownerUserId.trim()
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    const failed = await runBotMatrix(bot.hostId, {
      action: 'connect',
      botId: bot.id,
      homeserverUrl: homeserverUrl.trim(),
      user: user.trim(),
      password,
      ownerUserId: ownerUserId.trim()
    })
    setBusy(false)
    if (failed) {
      setError(errorText(t, failed))
    } else {
      close()
    }
  }
  const field = (
    id: string,
    label: string,
    value: string,
    onChange: (value: string) => void,
    props: React.ComponentProps<typeof Input> = {}
  ): React.JSX.Element => (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        disabled={busy}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        {...props}
      />
    </div>
  )
  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : close())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t('bots.matrix.setupTitle', 'Connect {{name}} to Matrix', { name: bot.name })}
          </DialogTitle>
          <DialogDescription>
            {t(
              'bots.matrix.setupNote',
              'Create a Matrix account for the bot on your homeserver first. Its password is used once to sign in and is not saved; the login is stored encrypted on this computer.'
            )}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(event) => void submit(event)}>
          {field(
            'matrix-homeserver',
            t('bots.matrix.homeserver', 'Homeserver address'),
            homeserverUrl,
            setHomeserverUrl,
            {
              placeholder: t('bots.matrix.homeserverPlaceholder', 'https://matrix.example.org')
            }
          )}
          {field('matrix-user', t('bots.matrix.botUser', 'The bot’s Matrix user'), user, setUser, {
            placeholder: t('bots.matrix.botUserPlaceholder', '@homeybot:example.org')
          })}
          {field(
            'matrix-password',
            t('bots.matrix.botPassword', 'The bot’s password'),
            password,
            setPassword,
            {
              type: 'password',
              autoComplete: 'new-password'
            }
          )}
          {field(
            'matrix-owner',
            t('bots.matrix.ownerId', 'Your Matrix ID (only you can ask at first)'),
            ownerUserId,
            setOwnerUserId,
            {
              placeholder: t('bots.matrix.ownerPlaceholder', '@you:example.org')
            }
          )}
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>
              {t('bots.matrix.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={busy || !ready}>
              {busy
                ? t('bots.matrix.connecting', 'Connecting…')
                : t('bots.matrix.connect', 'Connect')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
