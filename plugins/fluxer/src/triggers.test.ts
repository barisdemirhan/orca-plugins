import { assert, describe, test } from 'orca/testing'
import { agentPrompt, isValidWebhookUrl, signStandardWebhook, wakeEvent } from './triggers'

describe('signStandardWebhook', () => {
  test('matches the Standard Webhooks reference vector', () => {
    // From the Standard Webhooks spec: HMAC-SHA256 over `${id}.${timestamp}.${body}`, base64 key after whsec_.
    assert.equal(
      signStandardWebhook(
        'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        1614265330,
        '{"test": 2432232314}'
      ),
      'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
    )
  })
})

describe('isValidWebhookUrl', () => {
  test('https anywhere, http only on loopback, never credentials or other schemes', () => {
    assert.equal(isValidWebhookUrl('https://hooks.example.test/w/abc'), true)
    assert.equal(isValidWebhookUrl('http://127.0.0.1:8080/hook'), true)
    assert.equal(isValidWebhookUrl('http://localhost/hook'), true)
    assert.equal(isValidWebhookUrl('http://hooks.example.test/hook'), false)
    assert.equal(isValidWebhookUrl('https://user:pw@hooks.example.test/hook'), false)
    assert.equal(isValidWebhookUrl('javascript:alert(1)'), false)
    assert.equal(isValidWebhookUrl('not a url'), false)
  })
})

describe('agentPrompt', () => {
  test('embeds the event with channel, thread and message ids and tells the agent to answer with fluxer_post', () => {
    const event = wakeEvent(
      {
        kind: 'thread',
        text: 'what broke?',
        message: {
          id: '400',
          channel_id: '300',
          channel_type: 11,
          guild_id: '900',
          author: { id: '1', username: 'ayse' },
          content: 'what broke?',
          attachments: [{ id: '9', filename: 'log.txt', url: 'https://cdn.example.test/log.txt' }]
        }
      },
      'https://chat.example.test'
    )
    const prompt = agentPrompt(event, '  Answer in Turkish.  ')
    assert.match(prompt, /`fluxer_post`/)
    assert.match(prompt, /Owner instructions:\nAnswer in Turkish\.\n/)
    const embedded = JSON.parse(prompt.slice(prompt.indexOf('Fluxer event (JSON):\n') + 'Fluxer event (JSON):\n'.length))
    assert.deepEqual(embedded, {
      source: 'fluxer',
      kind: 'thread',
      server: 'https://chat.example.test',
      channel_id: '300',
      channel_type: 11,
      guild_id: '900',
      thread_id: '300',
      message_id: '400',
      author: { id: '1', username: 'ayse' },
      text: 'what broke?',
      attachments: [{ filename: 'log.txt', url: 'https://cdn.example.test/log.txt' }],
      reply: { channel_id: '300', reply_to: null }
    })
    assert.equal(agentPrompt(event, '   ').includes('Owner instructions'), false)
  })
})
