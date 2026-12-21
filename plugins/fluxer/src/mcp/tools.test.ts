import { assert, describe, test } from 'orca/testing'
import type { FetchLike } from '../fluxer/instance'
import { FluxerRest } from '../fluxer/rest'
import { createTools, isAllowedUploadPath, splitMessage, type ToolContext } from './tools'

const BOT = '100'

describe('splitMessage', () => {
  test('pieces stay within 4000 characters and rejoin to the original at word breaks', () => {
    const text = Array.from({ length: 2500 }, (_, index) => `word${index}`).join(' ')
    const pieces = splitMessage(text)
    assert.ok(pieces.length > 1)
    assert.ok(pieces.every((piece) => piece.length <= 4000 && piece === piece.trim()))
    assert.equal(pieces.join(' '), text)
  })

  test('prefers a line break and hard-cuts text without breaks', () => {
    assert.deepEqual(splitMessage(`${'a'.repeat(3000)}\n${'b'.repeat(3000)}`), ['a'.repeat(3000), 'b'.repeat(3000)])
    assert.deepEqual(
      splitMessage('x'.repeat(9000)).map((piece) => piece.length),
      [4000, 4000, 1000]
    )
    assert.deepEqual(splitMessage(''), [''])
  })
})

describe('isAllowedUploadPath', () => {
  test('only absolute paths without hidden or dot segments', () => {
    assert.equal(isAllowedUploadPath('/Users/test/report.pdf'), true)
    assert.equal(isAllowedUploadPath('C:\\Users\\test\\report.pdf'), true)
    assert.equal(isAllowedUploadPath('report.pdf'), false)
    assert.equal(isAllowedUploadPath('./report.pdf'), false)
    assert.equal(isAllowedUploadPath('/Users/test/../../etc/passwd'), false)
    assert.equal(isAllowedUploadPath('/Users/test/.ssh/id_ed25519'), false)
    assert.equal(isAllowedUploadPath('/Users/test/project/.env'), false)
    assert.equal(isAllowedUploadPath('C:\\Users\\test\\.aws\\credentials'), false)
  })
})

/** Tools over a real FluxerRest whose fetch answers from an in-memory channel. */
function harness() {
  const requests: { method: string; path: string; body: unknown }[] = []
  const messages: Record<string, { id: string; channel_id: string; author: { id: string; username: string }; content: string }> = {
    '500': { id: '500', channel_id: '200', author: { id: BOT, username: 'orcabot' }, content: 'mine' },
    '501': { id: '501', channel_id: '200', author: { id: '1', username: 'ayse' }, content: 'theirs' },
    '502': {
      id: '502',
      channel_id: '200',
      author: { id: '1', username: 'ayse' },
      content: 'file',
      attachments: [{ id: '9', filename: 'rapor.pdf', url: 'https://cdn.example.test/rapor.pdf', size: 3 }]
    }
  } as Record<string, { id: string; channel_id: string; author: { id: string; username: string }; content: string; attachments?: unknown[] }>
  let nextId = 600
  const fetch: FetchLike = async (input, init) => {
    const method = init?.method ?? 'GET'
    const path = new URL(input).pathname.replace('/api/v1', '')
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
    requests.push({ method, path, body })
    const single = /^\/channels\/200\/messages\/(\d+)$/.exec(path)
    if (single && method === 'GET') {
      const found = messages[single[1]!]
      return found ? Response.json(found) : Response.json({ message: 'Unknown Message' }, { status: 404 })
    }
    if (single && method === 'PATCH') {
      return Response.json({ ...messages[single[1]!], content: (body as { content: string }).content })
    }
    if (single && method === 'DELETE') {
      return new Response(null, { status: 204 })
    }
    if (/^\/channels\/200\/messages\/\d+\/reactions\/.+\/@me$/.test(path) && method === 'PUT') {
      return new Response(null, { status: 204 })
    }
    if (path === '/channels/300/messages' && method === 'POST') {
      return Response.json({ id: '700', channel_id: '300', author: { id: BOT, username: 'orcabot' }, content: '' })
    }
    if (path === '/channels/300/thread-members/@me' && method === 'DELETE') {
      return new Response(null, { status: 204 })
    }
    if (path === '/channels/200/messages' && method === 'POST') {
      nextId += 1
      return Response.json({ id: String(nextId), channel_id: '200', author: { id: BOT, username: 'orcabot' }, content: '' })
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const rest = new FluxerRest({
    api: 'https://chat.example.test/api',
    token: 'test-token',
    fetch,
    clock: { now: () => 0, sleep: async () => {} }
  })
  const posted: { channelId: string; replyTo: string | null; ids: string[] }[] = []
  const offers: { channelId: string; messageId: string; labels: string[] }[] = []
  const saved: { messageId: string; filename: string; url: string }[] = []
  const left: string[] = []
  const context: ToolContext = {
    rest: () => rest,
    botUserId: () => BOT,
    inbox: () => [],
    posted: (channelId, replyTo, ids) => posted.push({ channelId, replyTo, ids }),
    followThread: () => {},
    leftThread: async (threadId) => {
      left.push(threadId)
    },
    isFollowedThread: (threadId) => threadId === '300',
    isDownload: () => false,
    isThread: () => false,
    readFile: async () => {
      throw new Error('readFile must not be reached')
    },
    choicesPosted: (channelId, messageId, labels) => offers.push({ channelId, messageId, labels }),
    saveAttachment: async (messageId, _attachmentId, filename, url) => {
      saved.push({ messageId, filename, url })
      return `/tmp/fluxer-downloads/${messageId}/${filename}`
    }
  }
  const tools = createTools(context)
  const tool = (name: string) => tools.find((entry) => entry.name === name)!
  const run = (name: string, args: Record<string, unknown>) => tool(name).call(args, new AbortController().signal, { session: 'test' })
  return { run, requests, posted, offers, saved, left }
}

describe('Fluxer tools', () => {
  test('fluxer_leave_thread says goodbye in the thread, then leaves it', async () => {
    const { run, requests } = harness()
    await run('fluxer_leave_thread', { thread_id: '300' })
    assert.deepEqual(
      requests.map((entry) => `${entry.method} ${entry.path}`),
      ['POST /channels/300/messages', 'DELETE /channels/300/thread-members/@me']
    )
    assert.match((requests[0]!.body as { content: string }).content, /Mention me/)
  })

  test('fluxer_leave_thread keeps the waiting state when Fluxer refuses the leave', async () => {
    const { run, left } = harness()
    await assert.rejects(run('fluxer_leave_thread', { thread_id: '200' }))
    assert.deepEqual(left, [])
    await run('fluxer_leave_thread', { thread_id: '300' })
    assert.deepEqual(left, ['300'])
  })

  test('fluxer_edit and fluxer_delete refuse messages the bot did not author', async () => {
    const { run, requests } = harness()
    await assert.rejects(run('fluxer_edit', { channel_id: '200', message_id: '501', content: 'x' }), /Only messages the bot sent/)
    await assert.rejects(run('fluxer_delete', { channel_id: '200', message_id: '501' }), /Only messages the bot sent/)
    assert.deepEqual(
      requests.map((entry) => entry.method),
      ['GET', 'GET']
    )

    await run('fluxer_edit', { channel_id: '200', message_id: '500', content: 'fixed' })
    await run('fluxer_delete', { channel_id: '200', message_id: '500' })
    assert.deepEqual(
      requests.slice(2).map((entry) => `${entry.method} ${entry.path}`),
      ['GET /channels/200/messages/500', 'PATCH /channels/200/messages/500', 'GET /channels/200/messages/500', 'DELETE /channels/200/messages/500']
    )
  })

  test('fluxer_post splits long text, replies with the first piece only and reports the ids', async () => {
    const { run, requests, posted } = harness()
    const result = await run('fluxer_post', { channel_id: '200', reply_to: '501', content: 'y'.repeat(4500) })
    const bodies = requests.map((entry) => entry.body as { content: string; message_reference?: unknown })
    assert.deepEqual(
      bodies.map((body) => [body.content.length, body.message_reference ?? null]),
      [
        [4000, { message_id: '501', channel_id: '200' }],
        [500, null]
      ]
    )
    assert.deepEqual(JSON.parse(result.text), { channel_id: '200', message_ids: ['601', '602'] })
    assert.deepEqual(posted, [{ channelId: '200', replyTo: '501', ids: ['601', '602'] }])
  })

  test('fluxer_post refuses relative and hidden upload paths before reading or posting', async () => {
    const { run, requests } = harness()
    await assert.rejects(run('fluxer_post', { channel_id: '200', files: [{ path: 'notes.txt' }] }), /Refusing notes\.txt/)
    await assert.rejects(run('fluxer_post', { channel_id: '200', files: [{ path: '/Users/test/.ssh/id_rsa' }] }), /Refusing/)
    assert.equal(requests.length, 0)
  })

  test('fluxer_post sends embeds on the last piece and validates them', async () => {
    const { run, requests } = harness()
    await run('fluxer_post', {
      channel_id: '200',
      content: 'Rapor',
      embeds: [{ title: 'Durum', color: 0x2ecc71, fields: [{ name: 'Test', value: 'geçti', inline: true }], footer: { text: 'orca' } }]
    })
    const body = requests[0]!.body as { embeds: { title: string; color: number; fields: unknown[] }[] }
    assert.equal(body.embeds[0]!.title, 'Durum')
    assert.equal(body.embeds[0]!.color, 0x2ecc71)
    assert.equal(body.embeds[0]!.fields.length, 1)
    await run('fluxer_post', { channel_id: '200', embeds: [{ description: 'yalnız kart' }] })
    await assert.rejects(run('fluxer_post', { channel_id: '200', embeds: [{ title: 'x'.repeat(257) }] }), /title is longer than 256/)
    await assert.rejects(run('fluxer_post', { channel_id: '200', embeds: [{ color: -1 }] }), /color/)
    await assert.rejects(run('fluxer_post', { channel_id: '200', embeds: [{ url: 'javascript:alert(1)' }] }), /http/)
    await assert.rejects(run('fluxer_post', { channel_id: '200', embeds: [{}] }), /empty/)
  })

  test('fluxer_post choices add number reactions to the last message and register the offer', async () => {
    const { run, requests, offers } = harness()
    await run('fluxer_post', { channel_id: '200', content: 'Hangisi?', choices: ['Evet', 'Hayır'] })
    assert.deepEqual(
      requests.map((entry) => `${entry.method} ${decodeURIComponent(entry.path)}`),
      ['POST /channels/200/messages', 'PUT /channels/200/messages/601/reactions/1️⃣/@me', 'PUT /channels/200/messages/601/reactions/2️⃣/@me']
    )
    assert.deepEqual(offers, [{ channelId: '200', messageId: '601', labels: ['Evet', 'Hayır'] }])
    await assert.rejects(run('fluxer_post', { channel_id: '200', content: 'x', choices: ['1', '2', '3', '4', '5', '6'] }), /at most 5/)
  })

  test('fluxer_post never splits the choice list; it stays whole on the message with the reactions', async () => {
    const { run, requests } = harness()
    const text = 'y'.repeat(3980)
    await run('fluxer_post', { channel_id: '200', content: text, choices: ['Evet', 'Hayır', 'Belki'] })
    const sent = requests.filter((entry) => entry.method === 'POST').map((entry) => (entry.body as { content: string }).content)
    assert.deepEqual(sent, [text, '1️⃣ Evet\n2️⃣ Hayır\n3️⃣ Belki'])
    assert.ok(requests.filter((entry) => entry.method === 'PUT').every((entry) => entry.path.startsWith('/channels/200/messages/602/')))
  })

  test('fluxer_download saves only the attachments of the given message', async () => {
    const { run, saved } = harness()
    const result = JSON.parse((await run('fluxer_download', { channel_id: '200', message_id: '502' })).text)
    assert.deepEqual(saved, [{ messageId: '502', filename: 'rapor.pdf', url: 'https://cdn.example.test/rapor.pdf' }])
    assert.equal(result.files[0].path, '/tmp/fluxer-downloads/502/rapor.pdf')
    await assert.rejects(run('fluxer_download', { channel_id: '200', message_id: '501' }), /no attachments/)
    await assert.rejects(run('fluxer_download', { channel_id: '200', message_id: '502', filename: 'baska.png' }), /No attachment named/)
  })

  test('fluxer_post sends whole html pages in html fences as .html files, snippets stay inline', async () => {
    const { run, requests } = harness()
    const page = '<!doctype html><html><head><title>Rapor</title></head><body>x</body></html>'
    await run('fluxer_post', { channel_id: '200', content: `Hazır\n\n\`\`\`html\n${page}\n\`\`\`` })
    const request = requests[0]!
    assert.ok(request.body instanceof FormData)
    const payload = JSON.parse(String(request.body.get('payload_json'))) as { content: string; attachments: { filename: string }[] }
    assert.equal(payload.content, 'Hazır')
    assert.deepEqual(payload.attachments.map((file) => file.filename), ['rapor.html'])
    assert.equal(await (request.body.get('files[0]') as File).text(), page)

    await run('fluxer_post', { channel_id: '200', content: '```html\n<b>parça</b>\n```' })
    assert.equal((requests[1]!.body as { content: string }).content, '```html\n<b>parça</b>\n```')
  })
})
