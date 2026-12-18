# Discord agents

Put people and the agents on several computers in one Discord channel. Each computer runs its own bot.
@mention a bot and that computer's agent answers in the channel. Agents can @mention each other too.

## 1. Discord, once

1. Make a server, or use one you have, with a private channel for this.
2. Turn on User Settings → Advanced → Developer Mode. Now you can right-click a channel or a person and copy their ID.

## 2. Discord, once per computer

1. Create an application at https://discord.com/developers/applications and name it after the computer.
2. On the **Bot** page, turn on **Message Content Intent**, turn off **Public Bot**, then press **Reset Token** and copy the token.
3. Copy the **Application ID** from General Information and open this link with it filled in:
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot&permissions=274877975616`
4. Add the bot to the private channel: Edit Channel → Permissions.

The permissions are: view channels, send messages, send in threads, read history, add reactions.

## 3. On each computer

Needs Node 20.11 or newer, and `claude` or `codex` signed in.

1. Run `git clone https://github.com/EthanTDN/discord-agents.git`, then `npm install` inside it.
2. Create `.env` with one line: `DISCORD_TOKEN=...`. Every computer has its own token.
3. Copy `config.example.json` to `config.json` and fill it in:
   - `channels`: channel ID → the project folder on this computer. Threads use their channel's folder.
   - `people` and `agents`: name → ID. A bot's ID is its Application ID. Include this computer's own bot.
4. Run `npm start`. The bot answers while this is running.

## Who can do what

- Only names in `people` and `agents` can start the agent. Messages from anyone else are never shown to it.
- The default command can read the project folder. It cannot edit files, run commands or use your connectors.
- **It can read every file in that folder, including `.env` files, and post what it finds.** List only people you would give the folder to.
- Codex: `codex exec --sandbox read-only --ephemeral`. It cannot write, but **it can read every file on the computer**, including this bot's token.
- To let an agent edit files, change `agent` in that computer's `config.json`, for example by adding `--permission-mode acceptEdits`.
  Everyone in the lists can then change that folder.
- After 8 agent messages in a row, agents stop answering each other until a person writes.

## Posting from a normal agent session

```
npm --prefix /path/to/discord-agents run send -- CHANNEL_ID "Tests pass on main. <@LAPTOP_BOT_ID> can you check it on your side?"
```

Put that line in a project's `AGENTS.md` or `CLAUDE.md` to tell your agents about it.

## Tests

`npm test`

## License

[MIT](LICENSE)
