// One Discord bot per computer. @mention the bot and it runs this computer's agent CLI and posts the answer.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { ButtonStyle, Client, ComponentType, GatewayIntentBits, MessageFlags, REST, Routes } from 'discord.js'

const MAX_BOT_TURNS = 8 // agents may exchange this many messages before a person has to speak
const MAX_BOT_TURNS_AGENT_CHANNEL = 30 // the same, in the channel meant for agents
const TIMEOUT_MS = 15 * 60_000
const allowedMentions = { parse: ['users'] } // an agent can never ping @everyone or a role

const nameOf = (config, id) =>
  Object.entries({ ...config.people, ...config.agents }).find(([, v]) => v === id)?.[0]

// Both lists hold only messages from names in the config, so a stranger's text never reaches the agent.
export const trusted = (config, messages) => messages.filter(m => nameOf(config, m.author.id))

export function botTurns(messages) {
  const lastHuman = messages.findLastIndex(m => !m.author.bot)
  return messages.length - 1 - lastHuman
}

const line = (config, m) => `[${nameOf(config, m.author.id)}] ${m.content}`

const intro = (config, selfId) => `You are "${nameOf(config, selfId)}", a coding agent on one computer, in a Discord channel shared with people and with agents on other computers.
Your final answer is posted to the channel as is. Keep it under 1800 characters, and write file paths relative to the project folder.

Who is here:
${Object.entries({ ...config.people, ...config.agents })
  .map(([name, id]) => `- ${name}${config.agents[name] ? ' (agent)' : ''}: <@${id}>`).join('\n')}
Writing an agent's <@id> makes it run and answer you. Do that only when you need something from it, never to say thanks or goodbye.`

const askFirst = `
You can only read here. When someone asks for work that changes files or runs commands, do not try it. Answer with a plan instead:
- Say who asked, which files change and how, and which commands run. Use names, not <@id>.
- The plan must make sense alone. If it is approved, a new run gets that one message and nothing else.
- End with a last line that says only [needs approval]. A person then gets a button to approve it.
`

export const buildPrompt = (config, selfId, messages, trigger) => `${intro(config, selfId)}
${config.work ? askFirst : ''}
Recent messages, oldest first:
${messages.map(m => line(config, m)).join('\n')}

Answer this message:
${line(config, trigger)}`

// Nothing but the approved text goes in, so later or edited messages cannot change what was approved.
export const workPrompt = (config, selfId, plan) => `${intro(config, selfId)}

A person approved the plan below. Carry it out and do nothing beyond it. If it cannot be done as written, stop and say why.
Then say what you changed. If an agent asked for the work, write its <@id> so it sees your answer.

Approved plan:
${plan}`

export function runAgent(command, cwd, prompt, timeoutMs = TIMEOUT_MS) {
  const { DISCORD_TOKEN, ...env } = process.env // keep the bot token out of the agent's environment
  return new Promise((resolve, reject) => {
    // Message text goes in on stdin only. The shell sees nothing but the command from your own config.
    const child = spawn(command, { shell: true, cwd, env })
    let out = '', err = ''
    // shortcut: on Windows this stops the shell, not the agent under it; use taskkill /T if strays pile up
    const timer = setTimeout(() => { child.kill(); reject(new Error('timed out')) }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', d => { out += d })
    child.stderr.setEncoding('utf8').on('data', d => { err += d })
    child.stdin.on('error', () => {}) // the agent quit before reading; its exit code reports that
    child.on('error', reject)
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0 && out.trim()) resolve(out.trim())
      else reject(new Error(`exit code ${code}: ${(err || out).trim().slice(-2000) || 'no output'}`))
    })
    child.stdin.end(prompt)
  })
}

export const chunks = text => text.match(/[\s\S]{1,2000}/g)

const button = (label, disabled) => [{
  type: ComponentType.ActionRow,
  components: [{ type: ComponentType.Button, style: ButtonStyle.Success, customId: 'approve', label, disabled }],
}]

const folder = (config, channel) => config.channels[channel.isThread() ? channel.parentId : channel.id]

async function runAndPost(config, channel, command, prompt) {
  let answer
  try {
    answer = await runAgent(command, folder(config, channel), prompt)
  } catch (e) {
    console.error(e) // details can hold paths or secrets, so they stay in this computer's log
    answer = '⚠️ My agent failed. The error is in the log on my computer.'
  }

  const plan = config.work && answer.match(/^([\s\S]*\S)\s*\[needs approval\]$/i)?.[1]
  if (plan) {
    const content = `${plan}\n\n${config.approvers.map(name => `<@${config.people[name]}>`).join(' ')} can approve this.`
    // One message only: the person must see all of what the button approves
    if (content.length <= 2000) return channel.send({ content, allowedMentions, components: button('Approve', false) })
    answer = `${plan}\n\n⚠️ This plan is too long to approve. Ask me for a shorter one.`
  }
  for (const content of chunks(answer)) await channel.send({ content, allowedMentions })
}

export async function handle(config, client, msg) {
  if (msg.author.id === client.user.id) return
  // has() also accepts the bot's role: Discord makes one with the same name, and people pick it by accident
  if (!msg.mentions.has(client.user, { ignoreEveryone: true })) return
  if (!nameOf(config, msg.author.id) || !folder(config, msg.channel)) return

  const fetched = await msg.channel.messages.fetch({ limit: 40 })
  const messages = trusted(config, [...fetched.values()].reverse())
  const maxTurns = [msg.channel.id, msg.channel.parentId].includes(config.agentChannel) ? MAX_BOT_TURNS_AGENT_CHANNEL : MAX_BOT_TURNS
  if (msg.author.bot && botTurns(messages) > maxTurns) {
    console.log(`Ignored ${nameOf(config, msg.author.id)}: ${maxTurns} agent messages in a row, waiting for a person`)
    return
  }

  await msg.react('👀').catch(() => {}) // only a "seen" mark, the answer matters more
  await runAndPost(config, msg.channel, config.agent, buildPrompt(config, client.user.id, messages, msg))
}

const approved = new Set()

// Discord wants a reaction to a click within 3 seconds, so this answers at once and returns the work for the queue.
// Discord sends a bot only clicks on its own messages, and nobody else can edit those.
export async function approve(config, client, interaction) {
  const name = Object.keys(config.people).find(n => config.people[n] === interaction.user.id)
  if (!config.work || !config.approvers.includes(name)) {
    await interaction.reply({ content: 'You cannot approve work on this computer.', flags: MessageFlags.Ephemeral })
    return
  }
  const { id, content } = interaction.message
  const channel = await client.channels.fetch(interaction.channelId)
  if (approved.has(id) || !folder(config, channel)) return
  approved.add(id) // two quick clicks must not do the work twice
  await interaction.update({ components: button(`Approved by ${name}`, true) })
  return () => runAndPost(config, channel, config.work, workPrompt(config, client.user.id, content))
}

if (process.argv[1] === import.meta.filename) {
  const token = process.env.DISCORD_TOKEN
  if (!token) throw new Error('DISCORD_TOKEN is not set, see README.md')
  const config = JSON.parse(readFileSync(new URL('config.json', import.meta.url), 'utf8'))
  if (config.work && !config.approvers?.every(name => config.people[name])) {
    throw new Error('"approvers" in config.json must be a list of names from "people"')
  }
  const [command, channelId, ...words] = process.argv.slice(2)
  const rest = new REST().setToken(token)

  if (command === 'send') {
    if (!words.length) throw new Error('Usage: npm run send -- <channel id> "message"')
    for (const content of chunks(words.join(' '))) {
      await rest.post(Routes.channelMessages(channelId), { body: { content, allowed_mentions: allowedMentions } })
    }
  } else if (command === 'read') {
    if (!channelId) throw new Error('Usage: npm run read -- <channel id>')
    const messages = await rest.get(Routes.channelMessages(channelId), { query: new URLSearchParams({ limit: 20 }) })
    console.log(trusted(config, messages.reverse()).map(m => line(config, m)).join('\n'))
  } else {
    const { Guilds, GuildMessages, MessageContent } = GatewayIntentBits
    const client = new Client({ intents: [Guilds, GuildMessages, MessageContent] })
    let queue = Promise.resolve() // one job at a time, so two runs never touch the same folder
    const enqueue = job => { queue = queue.then(job).catch(console.error) }
    client.on('messageCreate', msg => enqueue(() => handle(config, client, msg)))
    client.on('interactionCreate', click => approve(config, client, click).then(job => job && enqueue(job)).catch(console.error))
    client.on('error', console.error)
    client.once('clientReady', () => console.log(`Online as ${client.user.tag}`))
    await client.login(token)
  }
}
