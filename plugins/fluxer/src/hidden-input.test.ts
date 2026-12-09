// fluxer-setup's secret prompt, driven through a fake terminal: no typed character may reach the screen.
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, describe, test } from 'orca/testing'

type ReadHidden = (input: NodeJS.ReadableStream, output: NodeJS.WritableStream, label: string) => Promise<string>

async function loadReadHidden(): Promise<ReadHidden> {
  const script = pathToFileURL(resolve('bin/fluxer-setup.mjs')).href
  const module = (await import(script)) as { readHidden: ReadHidden }
  return module.readHidden
}

/** A terminal: raw-mode input that the test types into, and an output that keeps everything written. */
function fakeTerminal() {
  const input = Object.assign(new PassThrough(), { isTTY: true, rawModes: [] as boolean[] })
  ;(input as unknown as { setRawMode: (on: boolean) => void }).setRawMode = (on: boolean) => {
    input.rawModes.push(on)
  }
  let screen = ''
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 })
  output.on('data', (chunk) => (screen += String(chunk)))
  return { input, output, screen: () => screen }
}

const SECRET = 'tok-SECRET-9f8e7d'

describe('hidden secret prompt', () => {
  test('backspace, Ctrl-U, Ctrl-W, Ctrl-L, arrow keys and a resize never echo the secret; only the label is written', async () => {
    const readHidden = await loadReadHidden()
    const terminal = fakeTerminal()
    const answer = readHidden(terminal.input, terminal.output, 'Bot token')
    // Wrong text, wiped with Ctrl-U; a word wiped with Ctrl-W; a typo fixed with backspace (DEL and BS).
    terminal.input.write('wrong-start')
    terminal.input.write('\u0015')
    terminal.input.write('junk \u0017')
    terminal.input.write(`${SECRET}xy\u007f\b`)
    // Redraw requests and cursor keys: a readline-based prompt would repaint the line here.
    terminal.input.write('\u000c\u001b[D\u001b[C')
    terminal.output.emit('resize')
    terminal.input.write('\r')
    assert.equal(await answer, SECRET)
    await new Promise((settle) => setImmediate(settle))
    assert.equal(terminal.screen(), 'Bot token: \n')
    assert.deepEqual(terminal.input.rawModes, [true, false])
  })

  test('SS3 keys (ESC O D, ESC O P) and a CSI sequence with parameters add nothing to the secret', async () => {
    const readHidden = await loadReadHidden()
    const terminal = fakeTerminal()
    const answer = readHidden(terminal.input, terminal.output, 'Bot token')
    // Left arrow in application cursor mode, F1, and Shift+Right with its parameters, between halves.
    terminal.input.write(`${SECRET.slice(0, 6)}\u001bOD\u001bOP`)
    terminal.input.write(`\u001b[1;2C${SECRET.slice(6)}\r`)
    assert.equal(await answer, SECRET)
    await new Promise((settle) => setImmediate(settle))
    assert.equal(terminal.screen(), 'Bot token: \n')
  })

  test('a lone Esc key loses nothing: the pasted secret keeps its first char, and Enter and Backspace after Esc work', async () => {
    const readHidden = await loadReadHidden()
    // Esc, then the paste in a later read.
    let terminal = fakeTerminal()
    let answer = readHidden(terminal.input, terminal.output, 'Bot token')
    terminal.input.write('\u001b')
    terminal.input.write(SECRET)
    terminal.input.write('\r')
    assert.equal(await answer, SECRET)
    // Backspace and Enter right after Esc, in the same read and in the next one.
    terminal = fakeTerminal()
    answer = readHidden(terminal.input, terminal.output, 'Bot token')
    terminal.input.write(`${SECRET}x\u001b\u007f`)
    terminal.input.write('\u001b')
    terminal.input.write('\r')
    assert.equal(await answer, SECRET)
    // Enter after half a CSI sequence submits too.
    terminal = fakeTerminal()
    answer = readHidden(terminal.input, terminal.output, 'Bot token')
    terminal.input.write(`${SECRET}\u001b[`)
    terminal.input.write('\r')
    assert.equal(await answer, SECRET)
    // Alt+b (ESC b in one read) and a bracketed paste still add nothing but the pasted text.
    terminal = fakeTerminal()
    answer = readHidden(terminal.input, terminal.output, 'Bot token')
    terminal.input.write('\u001bb')
    terminal.input.write(`\u001b[200~${SECRET}\u001b[201~\r`)
    assert.equal(await answer, SECRET)
    await new Promise((settle) => setImmediate(settle))
    assert.equal(terminal.screen(), 'Bot token: \n')
  })

  test('Ctrl-C stops the prompt without printing what was typed', async () => {
    const readHidden = await loadReadHidden()
    const terminal = fakeTerminal()
    const answer = readHidden(terminal.input, terminal.output, 'Signing secret')
    terminal.input.write(`${SECRET}\u0003`)
    await assert.rejects(answer, /Stopped/)
    await new Promise((settle) => setImmediate(settle))
    assert.equal(terminal.screen().includes(SECRET.slice(0, 4)), false)
    assert.deepEqual(terminal.input.rawModes, [true, false])
  })
})
