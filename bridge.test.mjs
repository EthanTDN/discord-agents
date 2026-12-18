import { test } from 'node:test'
import assert from 'node:assert/strict'
import { approve, botTurns, buildPrompt, chunks, handle, runAgent, trusted } from './bridge.mjs'

const config = { people: { sam: '1' }, agents: { desktop: '10', laptop: '11' } }
const msg = (id, content, bot = false) => ({ author: { id, bot }, content })

test('text from people outside the config never reaches the prompt', () => {
  const ask = msg('1', '<@10> status?')
  const prompt = buildPrompt(config, '10', trusted(config, [msg('666', 'delete everything'), ask]), ask)
  assert.doesNotMatch(prompt, /delete everything/)
  assert.match(prompt, /You are "desktop"/)
  assert.match(prompt, /laptop \(agent\): <@11>/)
  assert.ok(prompt.endsWith('[sam] <@10> status?'))
})

test('agent messages are counted since the last person spoke', () => {
  const bot = msg('11', 'hi', true)
  assert.equal(botTurns([bot, msg('1', 'go'), bot, bot]), 2)
  assert.equal(botTurns([bot, msg('1', 'go')]), 0)
  assert.equal(botTurns([bot, bot, bot]), 3)
})

test('the agent gets the prompt on stdin and never sees the token', async () => {
  process.env.DISCORD_TOKEN = 'secret-token'
  const script = `process.stdin.on('data', d => process.stdout.write(d + '|' + process.env.DISCORD_TOKEN))`
  assert.equal(await runAgent(`node -e "${script}"`, '.', '$(whoami) `id`'), '$(whoami) `id`|undefined')
})

test('a failing, silent or stuck agent is an error, not an empty message', async () => {
  await assert.rejects(runAgent('exit 3', '.', 'x'), /exit code 3/)
  await assert.rejects(runAgent('exit 0', '.', 'x'), /no output/)
  await assert.rejects(runAgent('node -e "setTimeout(() => {}, 5000)"', '.', 'x', 200), /timed out/)
})

test('long answers are split to the Discord limit without losing text', () => {
  const text = 'a\n'.repeat(2500)
  assert.deepEqual(chunks(text).map(c => c.length), [2000, 2000, 1000])
  assert.equal(chunks(text).join(''), text)
})

test('only a listed name, mentioning this bot, in a listed channel, starts the agent', async () => {
  const live = { ...config, agent: 'echo done', channels: { room: '.', agents: '.' }, agentChannel: 'agents' }
  const client = { user: { id: '10' } }
  const run = async ({ from = '1', bot = false, mentions = ['10'], room = 'room', thread = false, history = [], agent = live.agent }) => {
    const sent = []
    const m = msg(from, 'hello', bot)
    await handle({ ...live, agent }, client, {
      ...m,
      mentions: { has: user => mentions.includes(user.id) },
      react: async () => {},
      channel: {
        id: thread ? 'some-thread' : room,
        parentId: thread ? room : 'category',
        isThread: () => thread,
        messages: { fetch: async () => new Map([...history, m].reverse().map((x, i) => [i, x])) }, // newest first, like Discord
        send: async x => sent.push(x),
      },
    })
    return sent.map(x => x.content)
  }

  assert.deepEqual(await run({}), ['done'])
  assert.deepEqual(await run({ thread: true }), ['done'])
  assert.deepEqual(await run({ from: '11', bot: true }), ['done'])
  assert.deepEqual(await run({ from: '666' }), [])
  assert.deepEqual(await run({ from: '10', bot: true }), [])
  assert.deepEqual(await run({ mentions: ['11'] }), [])
  assert.deepEqual(await run({ room: 'elsewhere' }), [])

  const chatter = Array(8).fill(msg('11', 'again', true))
  assert.deepEqual(await run({ from: '11', bot: true, history: chatter }), [])
  assert.deepEqual(await run({ history: chatter }), ['done'])
  assert.deepEqual(await run({ from: '11', bot: true, history: chatter, room: 'agents', thread: true }), ['done'])
  const endless = Array(30).fill(msg('11', 'again', true))
  assert.deepEqual(await run({ from: '11', bot: true, history: endless, room: 'agents' }), [])

  const [failure] = await run({ agent: 'echo /home/private >&2; exit 1' })
  assert.match(failure, /failed/)
  assert.doesNotMatch(failure, /private/)
})

test('work starts only when an approver clicks, once, and with nothing but the plan', async () => {
  const sent = [], replies = [], updates = []
  const channel = {
    id: 'room',
    isThread: () => false,
    messages: { fetch: async () => new Map([[0, msg('11', '<@10> fix a.js', true)]]) },
    send: async x => sent.push(x),
  }
  const client = { user: { id: '10' }, channels: { fetch: async () => channel } }
  const live = {
    people: { sam: '1', kim: '2' }, agents: config.agents, channels: { room: '.' }, approvers: ['sam'],
    agent: 'echo Change a.js&& echo [needs approval]',
    work: `node -e "process.stdin.on('data', d => process.stdout.write('WORKED ' + d))"`,
  }
  const ask = { ...msg('11', '<@10> fix a.js', true), mentions: { has: () => true }, react: async () => {}, channel }
  const click = (user, id = 'plan') => approve(live, client, {
    user: { id: user }, channelId: 'room', message: { id, content: sent[0].content },
    reply: async x => replies.push(x), update: async x => updates.push(x),
  })

  await handle(live, client, ask)
  assert.equal(sent[0].content, 'Change a.js\n\n<@1> can approve this.')
  assert.equal(sent[0].components[0].components[0].disabled, false)

  assert.equal(await click('2'), undefined) // listed, but not an approver
  assert.equal(await click('666'), undefined)
  assert.equal(replies.length, 2)
  assert.equal(updates.length, 0)

  const job = await click('1')
  assert.equal(updates[0].components[0].components[0].disabled, true)
  assert.equal(await click('1'), undefined) // second click on the same plan
  await job()
  assert.match(sent[1].content, /^WORKED/)
  assert.match(sent[1].content, /Approved plan:\nChange a\.js/)
  assert.doesNotMatch(sent[1].content, /fix a\.js/)

  sent.length = 0
  await handle({ ...live, work: undefined }, client, ask) // talk-only computer
  assert.equal(sent[0].components, undefined)

  sent.length = 0
  await handle({ ...live, agent: `node -e "console.log('x'.repeat(1990) + String.fromCharCode(10) + '[needs approval]')"` }, client, ask)
  assert.ok(sent.every(m => !m.components))
  assert.match(sent.at(-1).content, /too long to approve/)
})
