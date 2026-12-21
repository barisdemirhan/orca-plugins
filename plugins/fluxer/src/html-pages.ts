// A reply that holds whole HTML pages in ```html fences goes out as .html files with the rest of
// the words, the way Orca's Slack path does (`splitHtmlDocumentFences`, `replyWithHtmlPages`).
// Snippets (a fence whose code does not start with a doctype or <html>) stay inline.

const WHOLE_HTML_DOCUMENT = /^\s*<(?:!doctype\s+html|html)[\s>]/i

type Fence = { char: string; length: number }

function openerOf(line: string): (Fence & { info: string }) | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) {
    return null
  }
  const marker = match[1]!
  const info = match[2]!.trim()
  // A backtick fence's info string cannot hold a backtick (that would be inline code).
  if (marker[0] === '`' && info.includes('`')) {
    return null
  }
  return { char: marker[0]!, length: marker.length, info }
}

function closes(line: string, fence: Fence): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)
  return !!match && match[1]![0] === fence.char && match[1]!.length >= fence.length
}

/** Splits out each html fence holding a full page; the rest of the text keeps its lines, with the
 *  blank lines around a removed page folded into one. */
export function splitHtmlDocuments(text: string): { text: string; documents: string[] } {
  const lines = text.split('\n')
  const SEAM = Symbol('page')
  const kept: (string | typeof SEAM)[] = []
  const documents: string[] = []
  let open: { start: number; fence: Fence; language: string; body: string[] } | null = null
  for (const [index, line] of lines.entries()) {
    const bare = line.replace(/\r$/, '')
    if (!open) {
      const opener = openerOf(bare)
      if (opener) {
        open = { start: index, fence: opener, language: opener.info.split(/\s/)[0] ?? '', body: [] }
      } else {
        kept.push(line)
      }
      continue
    }
    if (closes(bare, open.fence)) {
      const code = open.body.join('\n')
      if (open.language.toLowerCase() === 'html' && WHOLE_HTML_DOCUMENT.test(code)) {
        documents.push(code)
        kept.push(SEAM)
      } else {
        kept.push(...lines.slice(open.start, index + 1))
      }
      open = null
    } else {
      open.body.push(line)
    }
  }
  // An unclosed fence is left as written.
  if (open) {
    kept.push(...lines.slice(open.start))
  }
  if (documents.length === 0) {
    return { text, documents }
  }
  const out: string[] = []
  let seam = false
  for (const line of kept) {
    const blank = line === SEAM || !line.trim()
    if (line === SEAM) {
      while (out.length > 0 && !out.at(-1)?.trim()) {
        out.pop()
      }
      seam = true
    } else if (!(seam && blank)) {
      if (seam && out.length > 0) {
        out.push('')
      }
      seam = false
      out.push(line)
    }
  }
  return { text: out.join('\n'), documents }
}

/** A page's file name from its title, never one an earlier page took. */
export function htmlFileName(document: string, taken: Set<string>): string {
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(document)?.[1] ?? ''
  const slug = [
    ...title
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
  ]
    .slice(0, 60)
    .join('')
    .replace(/-+$/g, '')
  const stem = slug || 'page'
  let name = `${stem}.html`
  for (let n = 2; taken.has(name); n += 1) {
    name = `${stem}-${n}.html`
  }
  taken.add(name)
  return name
}
