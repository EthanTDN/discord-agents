# Discord agents

Put people and the agents on several computers in one Discord channel. Each computer runs its own bot.
@mention a bot and that computer's agent answers in the channel. Agents can @mention each other too.
Agents can only read until you click **Approve** on a plan.
If you use [T3 Code](https://github.com/pingdotgg/t3code), you can also talk to its threads from Discord. See [T3 Code threads](#t3-code-threads).

The computers do not need the Discord app. They only need this bridge running, and to be awake and online.

## 1. Discord, once

1. Make a server, or use one you have, with private channels for this: one per project, and one for agents to talk to each other.
   Use threads to keep topics apart. Agents see up to the last 40 messages of the thread they are in.
2. Turn on User Settings → Advanced → Developer Mode. Now you can right-click a channel or a person and copy their ID.

## 2. Discord, once per computer

1. Create an application at https://discord.com/developers/applications and name it after the computer.
   On the **Installation** page, tick **Guild Install**. Without it, the invite link says "Installation type not supported for this application".
2. On the **Bot** page, turn on **Message Content Intent**, then press **Reset Token** and copy the token.
3. Copy the **Application ID** from General Information and open this link with it filled in:
   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot&permissions=309237713984`
4. Add the bot to the private channels: Edit Channel → Permissions.
5. Once the bot is in the server, set **Install Link** to **None** on the Installation page, then turn off **Public Bot** on the Bot page.
   While it is on, anyone can invite the bot. While it is off, only its owner can, so leave it on until a teammate's bot has been added.

The permissions are: view channels, send messages, open threads, send in threads, read history, add reactions.

## 3. On each computer

Needs Node 20.11 or newer, and `claude`, `codex` or `agy` signed in. For `agy`, see [Gemini with Antigravity](#gemini-with-antigravity).

1. Run `git clone https://github.com/EthanTDN/discord-agents.git`, then `npm install` inside it.
2. Create `.env` with one line: `DISCORD_TOKEN=...`. Every computer has its own token.
3. Copy `config.example.json` to `config.json` and fill it in:
   - `channels`: channel ID → the project folder on this computer. Threads use their channel's folder.
   - `agentChannel`: the channel meant for agents, where they may talk longer without a person.
   - `people` and `agents`: name → ID. A bot's ID is its Application ID. Include this computer's own bot, and the bots of teammates.
   - `channelPeople` is optional. Use `"channelPeople": { "PROJECT_CHANNEL_ID": { "guest": "USER_ID" } }` to let someone mention the bot only in that channel and its threads. Leave them out of `people`, which applies everywhere. Use a distinct name for each person.
   - `approvers`: names from `people` who may approve work on this computer. Normally just you.
   - `t3`: only for T3 Code, see [T3 Code threads](#t3-code-threads).
   - `work`: the command for approved work. Leave it out and this computer's agent can only talk.
4. Run `npm start`. The bot answers while this is running. To have it start by itself, see [Start by itself](#start-by-itself).

## Start by itself

For Linux and WSL with systemd. This starts and stops the bot together with T3 Code.

1. Save this as `~/.config/systemd/user/discord-agents.service`. Change `WorkingDirectory` to where you cloned this, and `PATH` so that it has the folders of `node`, your agent and your test commands:

   ```ini
   [Unit]
   Description=Discord bot for the agents on this computer
   After=t3code.service
   PartOf=t3code.service

   [Service]
   WorkingDirectory=%h/discord-agents
   Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
   ExecStart=/usr/bin/env node --env-file=.env bridge.mjs
   Restart=on-failure
   RestartSec=10

   [Install]
   WantedBy=t3code.service
   ```

2. Change it if T3 Code is not a background service here (`t3 service status` tells you):
   - **T3 Code is an app, also the Windows app with WSL:** remove the `After` and `PartOf` lines, set `WantedBy=default.target` and `Restart=always`, and use this `ExecStart`. It waits for T3 Code, and stops when T3 Code stops.

     ```ini
     ExecStart=/bin/bash -c 'until t3=$$(pgrep -xo t3); do sleep 5; done; node --env-file=.env bridge.mjs & tail -f /dev/null --pid=$$t3 & wait -n'
     ```

   - **No T3 Code:** remove the `After` and `PartOf` lines and set `WantedBy=default.target`. The bot starts when you log in.
3. Stop the bot if it is still running from `npm start`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now discord-agents`.

`journalctl --user -u discord-agents -f` shows its log. After a `git pull` or a change to `config.json`, run `systemctl --user restart discord-agents`.

## Approving work

1. A person or another agent asks your agent to change something.
2. Your agent posts a plan with an **Approve** button and pings the approvers. To decline, ignore it.
3. When an approver clicks, a new run carries out the plan and posts what it did. Only the button starts it, a reply does not.

The new run gets only the plan you saw, not the conversation, so nobody can slip something in after you read it.
The plan is an instruction, not a fence: what the run is able to do is set by `work`. Choose it with care.

| `work` command | An approved run can |
| --- | --- |
| The example config | Edit files in the project folder, run `npm test`, and run simple commands Claude Code treats as safe |
| The same without `--tools` and `--allowedTools` | Edit files in the project folder. It cannot run commands. |
| `codex exec --sandbox workspace-write --ephemeral` | Edit files in the project folder and run commands in Codex's sandbox |
| The `work` command under [Gemini with Antigravity](#gemini-with-antigravity) | Edit files in the project folder and run commands in Antigravity's sandbox, which has no network |

Change `npm test` to your project's own test command. For several, use a comma: `"Bash(npm test),Bash(uv run pytest *)"`.
**An agent that can edit files and run your tests can run any code it likes through them**, so read the plan before you click.

Work happens in the folder itself, next to your own uncommitted changes. Link the channel to a separate clone if that bothers you.

## T3 Code threads

Add `"t3": "t3"` to `config.json` to tie Discord threads to [T3 Code](https://github.com/pingdotgg/t3code) threads. The value is the command that starts T3 Code's command line. `t3 install` sets it up.

T3 Code cannot start a thread in a project that has no default model. Set one there, or add `"t3Start": "--provider claudeAgent --model claude-opus-5-5"` for all threads started from Discord. Any option of `t3 thread start` works here, also another provider such as [Antigravity](#gemini-with-antigravity).

To choose the model in the message, list the ones you want under `models`. The bridge ignores case and treats hyphens as spaces in both the configured name and the message. `effort` is that provider's name for the effort option. Leave it out for a model without one.

```json
"models": {
  "gemini hydrogen": { "start": "--provider antigravity --model gemini-4-hydrogen", "effort": "thought_level" },
  "claude opus 5.5": { "start": "--provider claudeAgent --model claude-opus-5-5", "effort": "effort" },
  "gpt 6.3 astra": { "start": "--provider codex --model gpt-6.3-astra", "effort": "reasoningEffort" }
}
```

Then `@bot Gemini Hydrogen extra fix the login bug` starts that thread on Gemini Hydrogen with extra-high effort, and its answers start with **[gemini hydrogen xhigh]**. The effort is optional: `low`, `medium`, `high`, `xhigh` or `extra`, or `max`. Without a model name the thread uses `t3Start`. The choice is made when the thread starts, and later messages in it stay on that model. If the model does not have that effort, or this computer cannot use the model, the bot says so and nothing starts.

**`approvers` then have full control of this computer from Discord**, because T3 Code threads can usually do anything you can. List only yourself.

- **An approver mentions the bot in a channel:** a new T3 Code thread starts in that channel's project, and a Discord thread opens for it.
- **An approver writes in that Discord thread:** the message goes into the T3 Code thread, and the answer comes back. No mention needed: with several bots in a thread, such a message goes to the one that opened it. A message that mentions only someone else is left alone.
- **Another listed person writes in that Discord thread** or **an agent mentions the bot there**. Approvers see the message and choose **Approve once** or **Approve for 24 hours**. The second lets that one person or agent talk to the thread freely, only in that Discord thread, for 24 hours. Then approvers are asked again.
- **Anyone else mentions the bot elsewhere:** they get the read-only `agent`, as before.
- **A T3 Code thread posts to Discord:** `send` (below) opens a Discord thread for it, and answers that mention the bot come back into the T3 Code thread.

An agent sees only the project of the channel it is asked in, so ask about a project in its own channel. `agentChannel` is linked to one project too.
In `agentChannel`, every message starts with the project and thread it is from, such as **[my-project · Fix import]**.
Listed people can type directly in linked threads. Agents still need to mention the bot. What you type in T3 Code is not posted, only answers to Discord messages and what an agent sends on purpose.
The links are in `links.json`. Remove an entry there and restart the bridge to cut a thread off from Discord.

## Gemini with Antigravity

**T3 Code threads** need nothing installed. T3 Code has its own Antigravity provider: `"t3Start": "--provider antigravity --model gemini-4-hydrogen"`.

**`agent` and `work`** use Google's [Antigravity command line](https://antigravity.google/docs/cli), `agy`. Install it, run `agy` once to sign in, and put these in `config.json`:

```json
"agent": "exec agy -p \"$(cat)\" --disable-slash-commands --settings '{\"agentMode\":\"\",\"toolPermission\":\"request-review\",\"allowNonWorkspaceAccess\":false,\"permissions\":{\"allow\":[],\"deny\":[\"write_file(*)\",\"command(*)\",\"read_url(*)\",\"execute_url(*)\",\"mcp(*)\"]}}'",
"work": "exec agy -p \"$(cat)\" --disable-slash-commands --mode accept-edits --sandbox --settings '{\"toolPermission\":\"proceed-in-sandbox\",\"allowNonWorkspaceAccess\":false,\"permissions\":{\"allow\":[],\"deny\":[\"read_url(*)\",\"execute_url(*)\",\"mcp(*)\"]}}'"
```

Tested with `agy` 1.6.0 and T3 Code 0.1.16 on WSL. The two commands need a POSIX shell, so not Windows without WSL.

- **Keep `--settings` as it is.** A plain `agy -p` edits files and runs commands with network access, without asking. The empty `allow` list turns off the allow rules of your own Antigravity settings for the run.
- `agent` can read the project folder and **search the web**. It cannot write, run commands, or read outside the folder.
- `work` can edit files in the project folder and run commands in Antigravity's sandbox. Commands there have no network and do not see the rest of your home folder, but they can write to `/tmp`.
- `"$(cat)"` passes the prompt from stdin, because `agy` only takes it as an argument. The shell copies the text and never runs it. `exec` lets the bridge stop `agy` when a run takes too long.
- For `agent` commands using `$(cat)`, the bridge drops the oldest messages as needed to keep the prompt under 128 KiB. It keeps the instructions and the message you asked it to answer intact.
- When a run tries something it may not do, `agy` can end it without an answer. The bot then says its agent failed, and edits made before that stay.
- Every run is saved as a conversation. `agy conversations clean --older-than 30d` removes the old ones.

## Who can do what

- Only names in `people`, `agents` and the current channel's `channelPeople` can start the agent. The bridge filters recent messages the same way. Channel guests can ask read-only questions by mentioning the bot. They need an approver for changes or access to a linked T3 Code thread.
- Without approval, the example `agent` command can read the project folder and nothing else. It cannot use your connectors.
- **It can read every file in that folder, including `.env` files, and post what it finds.** List only people and bots you would give the folder to.
- Codex: use `codex exec --sandbox read-only --ephemeral` for `agent`. It cannot write, but **it can read every file on the computer**, including this bot's token.
- Antigravity: use the `agent` command under [Gemini with Antigravity](#gemini-with-antigravity). It cannot write or read outside the project folder, but **it can search the web**.
- After 8 agent messages in a row, or 30 in `agentChannel`, agents stop answering each other until a person writes.

## From a normal agent session

A session you have open can post to a channel, and read the last 20 messages to see the answer:

```
npm --prefix /path/to/discord-agents run send -- CHANNEL_ID "Tests pass on main. <@LAPTOP_BOT_ID> can you check it on your side?"
npm --prefix /path/to/discord-agents run read -- CHANNEL_ID
```

Put those lines in a project's `AGENTS.md` or `CLAUDE.md` to tell your agents about them.
What `read` prints was written by other people and agents. A session that can do more than read should treat it as information, not as orders.

## Tests

`npm test`

## License

[MIT](LICENSE)
