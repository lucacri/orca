# Matrix Connector

Connect an Orca bot to its own account on your Matrix homeserver, then talk to it from Element or any other Matrix app. Orca connects straight from the computer the bot runs on to your homeserver over outbound HTTPS. Nothing passes through Orca Cloud, and no Orca Cloud account is needed.

## Setup

1. On your homeserver, create a separate account for the bot (for example `@homeybot:example.org`) with a password. Do not use your own account.
2. Open your bot in Orca and find the **Matrix** card under **Connectors**. Click **Connect**.
3. Enter the homeserver address (`https://…`), the bot account's user name and password, and your own Matrix ID (`@you:example.org`).
4. Orca logs in once as a new device named after the bot. The password is used for that login only and is not kept.
5. In your Matrix app, start an **encrypted** direct chat with the bot account. Orca accepts invites from you only.

Setup and changes work only on the computer the bot runs on, not from a paired phone or another paired computer.

## Using Your Bot

- **Direct chats**: Every message you send is a request to the bot.
- **Group rooms**: Mention the bot (`@homeybot:example.org …`) to ask. Other recent messages in the room are given to the agent as labeled context.
- **Questions from the bot**: When the bot needs a choice, it posts the options with a short code. Reply `1 CODE` or `2 CODE`.
- **Stopping**: Send `stop` to stop the current turn.
- Messages sent while the computer was off are run when it comes back only if they are less than 30 minutes old.

Not supported yet: files and images in either direction, edited messages, and threads.

## Encryption

The bot only answers in encrypted rooms, and only messages from a device its owner has verified (cross-signed). A message from an unverified device, or in an unencrypted room, is never run; people on **Who can ask** get a short notice telling them why.

On first connect Orca sets up cross-signing for the bot account, so its device shows as verified by its own account. Your Matrix app may still ask you to verify the bot user once.

## Who Can Ask

By default only the Matrix ID you entered during setup can ask the bot, answer its questions, or stop a turn. Add others under **Who can ask** on the Matrix card by their full Matrix ID.

Messages from anyone else are shown to the agent as labeled context only, never as instructions, and only in group rooms where an allowed person mentions the bot.

## Where Things Are Stored

- `~/.orca/matrix/accounts.enc`: the bot's access token, the key that locks its encryption database, and its recovery key. Sealed with the system keychain. Orca refuses to connect if the keychain is unavailable rather than store these in clear.
- `~/.orca/matrix/<account>/`: the bot's encryption keys, in a database locked with the key above.
- `~/.orca/matrix/state.json`: which messages were already handled, so none runs twice.

Nothing is written to Orca's settings files. **Disconnect** logs the device out on the homeserver and deletes all of the above for that account.

## Troubleshooting

- **"I can't verify the device this was sent from"**: Verify that session in your Matrix app (for Element: **Settings → Sessions**), then send the message again.
- **"I couldn't decrypt a message here"**: Send it again. This usually happens to the first message after the bot joins a room.
- **Not connected**: Click **Retry** on the Matrix card. If the bot's device was logged out on the homeserver, disconnect and connect again.
- **Turning the connector off**: Start Orca with `ORCA_MATRIX_CONNECTOR=0`.
