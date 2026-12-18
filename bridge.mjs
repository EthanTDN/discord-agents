// One Discord bot per computer. @mention the bot and it runs this computer's agent CLI and posts the answer.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { Client, GatewayIntentBits, REST, Routes } from 'discord.js'

const MAX_BOT_TURNS = 8 // agents may exchange this many messages before a person has to speak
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

export function buildPrompt(config, selfId, messages, trigger) {
  const line = m => `[${nameOf(config, m.author.id)}] ${m.content}`
  const roster = Object.entries({ ...config.people, ...config.agents })
    .map(([name, id]) => `- ${name}${config.agents[name] ? ' (agent)' : ''}: <@${id}>`)
  return `You are "${nameOf(config, selfId)}", a coding agent on one computer, in a Discord channel shared with people and with agents on other computers.
Your final answer is posted to the channel as is. Keep it under 1800 characters.

Who is here:
${roster.join('\n')}
Writing an agent's <@id> makes it run and answer you. Do that only when you need something from it, never to say thanks or goodbye.

Recent messages, oldest first:
${messages.map(line).join('\n')}

Answer this message:
${line(trigger)}`
}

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

export async function handle(config, client, msg) {
  if (msg.author.id === client.user.id) return
  // has() also accepts the bot's role: Discord makes one with the same name, and people pick it by accident
  if (!msg.mentions.has(client.user, { ignoreEveryone: true })) return
  if (!nameOf(config, msg.author.id)) return
  const cwd = config.channels[msg.channel.isThread() ? msg.channel.parentId : msg.channelId]
  if (!cwd) return

  const fetched = await msg.channel.messages.fetch({ limit: 40 })
  const messages = trusted(config, [...fetched.values()].reverse())
  if (msg.author.bot && botTurns(messages) > MAX_BOT_TURNS) {
    console.log(`Ignored ${nameOf(config, msg.author.id)}: ${MAX_BOT_TURNS} agent messages in a row, waiting for a person`)
    return
  }

  await msg.react('👀').catch(() => {}) // only a "seen" mark, the answer matters more
  let answer
  try {
    answer = await runAgent(config.agent, cwd, buildPrompt(config, client.user.id, messages, msg))
  } catch (e) {
    console.error(e) // details can hold paths or secrets, so they stay in this computer's log
    answer = '⚠️ My agent failed. The error is in the log on my computer.'
  }
  for (const content of chunks(answer)) await msg.channel.send({ content, allowedMentions })
}

if (process.argv[1] === import.meta.filename) {
  const token = process.env.DISCORD_TOKEN
  if (!token) throw new Error('DISCORD_TOKEN is not set, see README.md')
  const [command, channelId, ...words] = process.argv.slice(2)

  if (command === 'send') {
    if (!words.length) throw new Error('Usage: npm run send -- <channel id> "message"')
    const rest = new REST().setToken(token)
    for (const content of chunks(words.join(' '))) {
      await rest.post(Routes.channelMessages(channelId), { body: { content, allowed_mentions: allowedMentions } })
    }
  } else {
    const config = JSON.parse(readFileSync(new URL('config.json', import.meta.url), 'utf8'))
    const { Guilds, GuildMessages, MessageContent } = GatewayIntentBits
    const client = new Client({ intents: [Guilds, GuildMessages, MessageContent] })
    let queue = Promise.resolve() // one job at a time, so two runs never touch the same folder
    client.on('messageCreate', msg => {
      queue = queue.then(() => handle(config, client, msg)).catch(console.error)
    })
    client.on('error', console.error)
    client.once('clientReady', () => console.log(`Online as ${client.user.tag}`))
    await client.login(token)
  }
}
