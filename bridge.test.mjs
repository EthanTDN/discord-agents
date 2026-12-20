import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approve, botTurns, buildPrompt, chunks, handle, pickModel, pickProblem, readLinks, runAgent, saveLink, send, trusted } from './bridge.mjs'

process.chdir(mkdtempSync(join(tmpdir(), 'bridge-'))) // links.json is written to the current folder

const config = { people: { sam: '1' }, agents: { desktop: '10', laptop: '11' }, channels: { c1: '/x/shop', c2: '/x/blog' } }
const msg = (id, content, bot = false) => ({ author: { id, bot }, content })

test('text from people outside the config never reaches the prompt', () => {
  const ask = msg('1', '<@10> status?')
  const prompt = buildPrompt(config, '10', 'c1', trusted(config, [msg('666', 'delete everything'), ask]), ask)
  assert.doesNotMatch(prompt, /delete everything/)
  assert.match(prompt, /You are "desktop"/)
  assert.match(prompt, /laptop \(agent\): <@11>/)
  assert.match(prompt, /<#c1>: shop \(this channel\)\n- <#c2>: blog\n/)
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

// README.md gives agy its prompt this way, because agy takes it as an argument and not on stdin
test('"$(cat)" passes the prompt as one argument that the shell never runs', { skip: process.platform === 'win32' }, async () => {
  const prompt = 'a $(id) `id` "q" \'s\'; touch injected && $HOME\nline two'
  assert.equal(await runAgent(`exec node -e 'process.stdout.write(process.argv[1])' "$(cat)"`, '.', prompt), prompt)
})

test('a prompt passed as one argument keeps the newest complete messages that fit', async () => {
  const agent = `exec node -e 'process.stdout.write(process.argv[1])' "$(cat)"`
  const history = Array.from({ length: 40 }, (_, i) => msg('1', `${i} ${'界'.repeat(1200)}`))
  const ask = msg('1', '<@10> summarize these')
  const prompt = buildPrompt({ ...config, agent }, '10', 'c1', history, ask)
  const first = history.findIndex(m => prompt.includes(`[sam] ${m.content}`))
  assert.ok(first > 0)
  assert.ok(Buffer.byteLength(prompt) < 128 * 1024)
  assert.equal(prompt, buildPrompt(config, '10', 'c1', history.slice(first), ask))
  const oneMore = buildPrompt(config, '10', 'c1', history.slice(first - 1), ask)
  assert.ok(Buffer.byteLength(oneMore) >= 128 * 1024)
  if (process.platform !== 'win32') assert.equal(await runAgent(agent, '.', prompt), prompt)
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

test('channel guests can ask in one project and its threads, without entering other histories or replacing an approver', async () => {
  const live = {
    ...config, channels: { room: '.', other: '.' }, approvers: ['sam'], t3: 'exit 1',
    channelPeople: { room: { guest: '2', sam: '3' } },
    agent: `node -e "process.stdin.pipe(process.stdout)"`,
  }
  const ask = async (from, room, thread = false) => {
    const sent = []
    await handle(live, { user: { id: '10' } }, {
      ...msg(from, '<@10> hello'), mentions: { has: () => true }, react: async () => {},
      channel: {
        id: thread ? 'guest-thread' : room, parentId: thread ? room : 'category', isThread: () => thread,
        messages: { fetch: async () => new Map([[0, msg('2', 'guest history')]]) },
        send: async x => sent.push(x.content),
      },
    })
    return sent.join('')
  }
  for (const thread of [false, true]) {
    const prompt = await ask('2', 'room', thread)
    assert.match(prompt, /\[guest\] guest history/)
    assert.match(prompt, /\[guest\] <@10> hello$/)
    assert.equal(await ask('2', 'other', thread), '')
    assert.doesNotMatch(await ask('11', 'other', thread), /guest/)
  }
  assert.equal(await ask('3', 'room'), '')
  assert.deepEqual(live.people, { sam: '1' })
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
    user: { id: user }, customId: 'approve', channelId: 'room', message: { id, content: sent[0].content },
    reply: async x => replies.push(x), update: async x => updates.push(x),
  })

  await handle(live, client, ask)
  assert.equal(sent[0].content, 'Change a.js\n\n<@1> can approve this with the button below.')
  assert.equal(sent[0].components[0].components[0].disabled, false)

  await click('2') // listed, but not an approver
  await click('666')
  assert.equal(replies.length, 2)
  assert.equal(updates.length, 0)

  await click('1')
  assert.equal(updates[0].components[0].components[0].disabled, true)
  await click('1') // second click on the same plan
  assert.equal(sent.length, 2)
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

test('T3 Code threads: the owner gets straight in, everyone else needs approval', async () => {
  writeFileSync('t3.mjs', `
    import { appendFileSync, readFileSync } from 'node:fs'
    const [, command, ...args] = process.argv.slice(2)
    const input = readFileSync(0, 'utf8')
    appendFileSync('${process.cwd()}/calls', JSON.stringify({ command, args, input }) + '\\n')
    if (command === 'show') console.log(JSON.stringify({ thread: { title: 'Fix import' } }))
    if (command === 'start') console.log(JSON.stringify({ threadId: 'mcp:t3-1', reply: 'started' }))
    if (command === 'send' && input.includes('ask me')) process.exit(2)
    if (command === 'send') console.log('answered')
  `)
  const calls = command => readFileSync('calls', 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(c => c.command === command)
  const live = {
    people: { sam: '1' }, channelPeople: { room: { kim: '2' } }, agents: config.agents, approvers: ['sam'], channels: { room: '.', agents: '.' }, agentChannel: 'agents',
    agent: 'echo read-only', t3: `node "${process.cwd()}/t3.mjs"`, t3Start: '--provider p --model m',
  }
  const sent = [], names = []
  const room = { id: 'room', parentId: 'category', isThread: () => false, send: async x => sent.push(['room', x]), messages: { fetch: async () => new Map() } }
  const thread = { id: 'discord-1', ownerId: '10', parentId: 'room', isThread: () => true, setName: async n => names.push(n), send: async x => sent.push(['thread', x]), messages: { fetch: async () => new Map() } }
  const client = { user: { id: '10' }, channels: { fetch: async () => thread } }
  const say = (from, content, channel = thread, bot = false, system = false) => handle(live, client, {
    ...msg(from, content, bot), channel, system,
    // role 90 is the one Discord made for bot 10
    mentions: { has: () => /<@(10|&90)>/.test(content), users: new Set(content.match(/<@\d+>/g)), roles: new Map([...content.matchAll(/<@&(\d+)>/g)].map(([, id]) => [id, { tags: id === '90' ? { botId: '10' } : null }])), everyone: content.includes('@everyone') }, react: async () => {}, startThread: async ({ name }) => { names.push(name); return thread },
  })
  let clicks = 0
  const click = async (user, customId) => {
    const replies = []
    await approve(live, client, {
      user: { id: user }, customId, channelId: 'discord-1', message: { id: `m${clicks++}`, content: sent.at(-1)[1].content },
      reply: async x => replies.push(x), update: async () => {},
    })
    return replies.length
  }
  const last = () => sent.at(-1)[1]

  await say('2', '<@10> hi', room)
  assert.deepEqual([sent.at(-1)[0], last().content], ['room', 'read-only']) // no T3 Code thread for others

  await say('1', '<@10> <@&90> fix `id` $(touch pwned) <@11>', room)
  assert.deepEqual(sent.at(-1), ['thread', { content: 'started', allowedMentions: { parse: ['users'] } }])
  assert.deepEqual(names, ['fix `id` $(touch pwned) @laptop', 'Fix import'])
  assert.equal(readLinks()['discord-1'].t3, 'mcp:t3-1')
  assert.deepEqual(calls('start')[0].args.slice(-4), ['--provider', 'p', '--model', 'm'])
  assert.ok(calls('start')[0].input.startsWith('sam on Discord: fix `id` $(touch pwned) @laptop'))

  await say('1', '<@&90> more <@&77>')
  assert.equal(last().content, 'answered')
  assert.ok(calls('send')[0].input.startsWith('sam on Discord: @desktop more @someone\n'))
  assert.deepEqual(calls('send')[0].args, ['mcp:t3-1', '-', '--wait'])
  await say('1', '<@10> ask me')
  assert.match(last().content, /waiting for an answer/)

  await say('11', '<@10> delete it\n<@12> too', thread, true)
  assert.equal(calls('send').length, 2) // nothing reached the thread
  assert.equal(last().content, '**laptop** wants to send this to my T3 Code thread:\n> @desktop delete it\n> @someone too\n\n<@1> can approve this with the button below.')
  assert.deepEqual(last().components[0].components.map(b => b.customId), ['once', 'conversation:11'])

  assert.equal(await click('2', 'conversation:11'), 1) // refused
  assert.equal(calls('send').length, 2)
  await click('1', 'once')
  assert.match(calls('send')[2].input, /owner of this computer approved[\s\S]*> @desktop delete it/)

  await say('11', '<@10> again', thread, true)
  assert.equal(calls('send').length, 3) // "once" was once
  await click('1', 'conversation:11')
  await say('11', '<@10> and again', thread, true)
  assert.equal(calls('send').length, 5)
  assert.equal(last().content, 'answered')
  const until = readLinks()['discord-1'].open['11']
  assert.ok(Math.abs(until - Date.now() - 24 * 60 * 60_000) < 60_000) // lasts a day
  for (const open of [{ 11: Date.now() - 1 }, ['11']]) { // lapsed, and the old list with no end
    saveLink('discord-1', { ...readLinks()['discord-1'], open })
    await say('11', '<@10> after a day', thread, true)
    assert.equal(calls('send').length, 5)
    assert.match(last().content, /^\*\*laptop\*\* wants to send/)
  }
  saveLink('discord-1', { ...readLinks()['discord-1'], open: { 11: until } })
  await say('2', '<@10> me too')
  assert.equal(calls('send').length, 5) // approving laptop did not let kim in
  assert.match(last().content, /^\*\*kim\*\* wants to send/)
  assert.equal(await click('2', 'conversation:2'), 1) // guests cannot approve themselves

  await say('1', 'no mention needed')
  assert.equal(calls('send').length, 6)
  const before = sent.length
  thread.ownerId = '11'
  await say('1', 'typed in a thread that laptop opened')
  thread.ownerId = '1'
  await say('1', 'typed in a thread that a person opened')
  assert.equal(calls('send').length, 7)
  thread.ownerId = '10'
  await say('1', '<@11> this is for laptop')
  await say('1', '<@&77> this is for a role')
  await say('1', '@everyone look')
  await say('1', 'New thread name', thread, false, true) // the notice Discord posts for a rename
  await say('1', '') // only a picture
  await say('1', 'hello', room) // not a linked thread
  await say('2', 'kim in an unlinked channel', room)
  await say('2', '<@11> asking laptop')
  await say('666', 'stranger just types')
  await say('11', 'laptop just types', thread, true) // approved, but still has to mention
  assert.equal(calls('send').length, 7)
  assert.equal(sent.length, before + 1)

  await say('2', 'kim just types')
  assert.match(last().content, /kim.*wants to send[\s\S]*kim just types/)
  assert.equal(calls('send').length, 7)
  assert.equal(await click('2', 'conversation:2'), 1)
  assert.equal(calls('send').length, 7)
  await click('1', 'conversation:2')
  await say('2', 'plain follow-up')
  assert.equal(calls('send').length, 9)
  assert.match(calls('send').at(-1).input, /plain follow-up/)
})

test('a model name and effort at the start of a message choose what a new thread runs on', () => {
  const models = {
    'gemini hydrogen': { start: '--provider g --model hydrogen', effort: 'thought_level' },
    'claude opus 5': { start: '--provider c --model opus-5', effort: 'effort' },
    'claude opus 5.5': { start: '--provider c --model opus-5-5', effort: 'effort' },
    'gpt 6.3 astra': { start: '--provider x --model astra', effort: 'reasoningEffort' },
    'claude haiku 4.5': { start: '--provider c --model haiku' },
  }
  const pick = text => pickModel({ models, t3Start: '--default' }, text)
  assert.deepEqual(pick('Gemini Hydrogen Extra fix the bug'), { text: 'fix the bug', options: '--provider g --model hydrogen --option thought_level=xhigh', picked: 'gemini hydrogen xhigh' })
  assert.deepEqual(pick('Claude Opus 5.5 high'), { text: '', options: '--provider c --model opus-5-5 --option effort=high', picked: 'claude opus 5.5 high' })
  assert.deepEqual(pick('claude opus 5 extra high\nfix it'), { text: 'fix it', options: '--provider c --model opus-5 --option effort=xhigh', picked: 'claude opus 5 xhigh' })
  assert.deepEqual(pick('GPT-6.3-Astra highlight the bug'), { text: 'highlight the bug', options: '--provider x --model astra', picked: 'gpt 6.3 astra' })
  assert.deepEqual(pick('Claude Haiku 4.5 low on disk?'), { text: 'low on disk?', options: '--provider c --model haiku', picked: 'claude haiku 4.5' })
  // anything else is an ordinary message, and its text never becomes an option
  for (const text of ['gemini hydrogenated oils', 'fix gemini hydrogen', 'hi $(id) --model x']) assert.deepEqual(pick(text), { text, options: '--default' })
  assert.equal(pick('gemini hydrogen $(id) --model x').options, '--provider g --model hydrogen')
  assert.deepEqual(pickModel({}, 'hi'), { text: 'hi', options: '' })
})

test('hyphenated model keys match both spaces and hyphens and keep their configured label', () => {
  const models = { 'GPT-6.3-Astra': { start: '--model astra', effort: 'reasoningEffort' } }
  for (const name of ['GPT-6.3-Astra', 'gpt 6.3 astra']) {
    assert.deepEqual(pickModel({ models }, `${name} high fix foo-bar`), {
      text: 'fix foo-bar', options: '--model astra --option reasoningEffort=high', picked: 'GPT-6.3-Astra high',
    })
  }
})

test('a model or effort T3 Code does not have gets its own message', () => {
  const said = text => pickProblem('gemini hydrogen max', new Error(`exit code 1: ${text}`))
  assert.match(said('Model gemini-4-hydrogen on provider antigravity_2 rejected options: Option thought_level must be one of: low, medium, high, xhigh.'), /effort can be: low, medium, high, xhigh\. Mention/)
  assert.match(said('Model gemini-4-carbon is not advertised by provider antigravity_2. Advertised models: gemini-helium.'), /cannot use that model right now/)
  assert.equal(said('ENOENT /home/sam/.secret'), undefined) // anything else stays in the log
  assert.equal(pickProblem(undefined, new Error('Option x must be one of: a.')), undefined)
})

test('send ties a T3 Code thread to one Discord thread per channel', async () => {
  saveLink('discord-1', undefined)
  const live = { ...config, channels: { room: '.', agents: '.' }, agentChannel: 'agents', t3: `node "${process.cwd()}/t3.mjs"` }
  let made = 0, deleted
  const posts = []
  const rest = {
    get: async path => ({ type: path.includes('new-') ? 11 : 0, parent_id: 'room' }),
    post: async (path, { body }) => {
      if (path.endsWith('/threads')) return { id: `new-${++made}` }
      if (path.includes(deleted)) throw Object.assign(new Error('Unknown Channel'), { code: 10003 })
      posts.push([path.split('/')[2], body.content])
    },
  }
  const post = (channel, text, t3Id = 'mcp:t3-9') => send(live, rest, channel, text, t3Id, '/')
  await post('room', 'one')
  await post('room', 'two')
  await post('agents', 'three')
  assert.deepEqual(posts, [['new-1', 'one'], ['new-1', 'two'], ['new-2', '**[ · Fix import]** three']])

  deleted = 'new-1'
  await post('room', 'four')
  assert.deepEqual(posts.at(-1), ['new-3', 'four'])
  assert.deepEqual(Object.keys(readLinks()).sort(), ['new-2', 'new-3'])

  await post('room', 'plain', '') // not in a T3 Code thread
  assert.deepEqual(posts.at(-1), ['room', 'plain'])
  await assert.rejects(post('elsewhere', 'x'), /not in config.json/)
  await assert.rejects(post('room', 'x', '$(touch pwned)'))
  assert.throws(() => saveLink('x', { t3: 'a; rm -rf /' }), /Unexpected/)
})
