import { readFile } from 'node:fs/promises'
import { assert, describe, test } from 'orca/testing'
import { BOT_PERMISSIONS, PERMISSION_BITS, REQUIRED_PERMISSIONS, inviteUrl } from './permissions'

describe('bot permissions', () => {
  test('the README states the same permissions value and lists every permission with its bit', async () => {
    const readme = await readFile('README.md', 'utf8')
    const stated = /`permissions` değeri: \*\*`(\d+)`\*\*/.exec(readme)?.[1]
    assert.equal(stated, BOT_PERMISSIONS)
    for (const { name } of REQUIRED_PERMISSIONS) {
      assert.ok(readme.includes(`| \`${name}\` | ${PERMISSION_BITS[name]} |`), `README lists ${name}`)
    }
  })

  test('the invite link asks for those permissions as a bot', () => {
    const url = new URL(inviteUrl('https://chat.example.test/', '555000'))
    assert.equal(url.origin + url.pathname, 'https://chat.example.test/oauth2/authorize')
    assert.equal(url.searchParams.get('client_id'), '555000')
    assert.equal(url.searchParams.get('scope'), 'bot')
    assert.equal(url.searchParams.get('permissions'), '2251800149355601')
  })
})
