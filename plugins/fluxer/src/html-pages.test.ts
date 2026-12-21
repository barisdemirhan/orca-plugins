import { assert, describe, test } from 'orca/testing'
import { htmlFileName, splitHtmlDocuments } from './html-pages'

const PAGE = '<!doctype html>\n<html><head><title>Haftalık Rapor</title></head><body>x</body></html>'

describe('splitHtmlDocuments', () => {
  test('a whole page in an html fence becomes a document and the rest of the text stays', () => {
    const split = splitHtmlDocuments(`Hazır:\n\n\`\`\`html\n${PAGE}\n\`\`\`\n\nİyi okumalar.`)
    assert.deepEqual(split.documents, [PAGE])
    assert.equal(split.text, 'Hazır:\n\nİyi okumalar.')
  })

  test('snippets, other languages, unclosed fences and plain text are left as written', () => {
    for (const text of [
      '```html\n<div>parça</div>\n```',
      `\`\`\`js\n${PAGE}\n\`\`\``,
      `\`\`\`html\n${PAGE}`,
      'sade metin'
    ]) {
      const split = splitHtmlDocuments(text)
      assert.deepEqual(split.documents, [])
      assert.equal(split.text, text)
    }
  })

  test('a longer outer fence keeps a page inside it as code, and ~~~ fences work', () => {
    const nested = `\`\`\`\`md\n\`\`\`html\n${PAGE}\n\`\`\`\n\`\`\`\``
    assert.deepEqual(splitHtmlDocuments(nested).documents, [])
    assert.deepEqual(splitHtmlDocuments(`~~~html\n${PAGE}\n~~~`).documents, [PAGE])
  })

  test('file names come from the title, never repeat, and fall back to page', () => {
    const taken = new Set<string>()
    assert.equal(htmlFileName(PAGE, taken), 'haftalık-rapor.html')
    assert.equal(htmlFileName(PAGE, taken), 'haftalık-rapor-2.html')
    assert.equal(htmlFileName('<html></html>', taken), 'page.html')
  })
})
