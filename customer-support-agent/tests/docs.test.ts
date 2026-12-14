import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { chunkPage, parseLlmsFull, passagesHash, splitTable } from '../lib/docs'

const SAMPLE = `# Site, Full Content
> preamble

## Product
- not a page: no Source line

## Quickstart
Source: https://example.com/docs/quickstart
Documentation > Getting started

Install the SDK.

#### Send a request
Point the client at the base URL.

## A blog post
Source: https://example.com/blog/post
Text.
`

describe('parseLlmsFull', () => {
  it('keeps pages with a Source line, under the prefix', () => {
    const pages = parseLlmsFull(SAMPLE, ['https://example.com/docs'])
    assert.deepEqual(pages.map((p) => p.url), ['https://example.com/docs/quickstart'])
    assert.equal(pages[0].title, 'Quickstart')
    assert.ok(!pages[0].text.includes('Source:'))
  })

  it('keeps pages under any of several prefixes', () => {
    const pages = parseLlmsFull(SAMPLE, ['https://example.com/docs', 'https://example.com/blog'])
    assert.deepEqual(pages.map((p) => p.url), ['https://example.com/docs/quickstart', 'https://example.com/blog/post'])
  })

  it('keeps every page without a prefix', () => {
    assert.equal(parseLlmsFull(SAMPLE).length, 2)
  })
})

describe('chunkPage', () => {
  it('splits at section headings and labels each passage with its page and section', () => {
    const [page] = parseLlmsFull(SAMPLE, ['https://example.com/docs'])
    const passages = chunkPage(page)
    assert.deepEqual(passages.map((p) => p.heading), ['Quickstart', 'Quickstart > Send a request'])
    assert.equal(passages[1].text, 'Point the client at the base URL.')
  })

  it('packs paragraphs up to the limit without cutting one', () => {
    const page = { title: 'T', url: 'u', text: ['a'.repeat(900), 'b'.repeat(900), 'c'.repeat(50)].join('\n\n') }
    const passages = chunkPage(page, 1000)
    assert.equal(passages.length, 2)
    assert.equal(passages[0].text, 'a'.repeat(900))
  })

  it('leaves out navigation sections such as Related', () => {
    const page = { title: 'T', url: 'u', text: 'Body.\n\n### Related\n\n- [A](/a)\n- [B](/b)' }
    assert.deepEqual(chunkPage(page).map((p) => p.heading), ['T'])
  })
})

describe('passagesHash', () => {
  const page = { title: 'Quickstart', url: 'https://example.com/docs/quickstart', text: 'Install the SDK.\n\n### Send a request\nPoint the client at the base URL.' }

  it('is the same for the same docs and changes when a passage does', () => {
    const before = passagesHash(chunkPage(page))
    assert.equal(before, passagesHash(chunkPage({ ...page })))
    assert.notEqual(before, passagesHash(chunkPage({ ...page, text: page.text.replace('base URL', 'gateway URL') })))
  })

  it('reads an index the way it reads the docs: the embedding beside a passage changes nothing', () => {
    const passages = chunkPage(page)
    const indexed = passages.map((passage) => ({ ...passage, embedding: [0.1, 0.2] }))
    assert.equal(passagesHash(indexed), passagesHash(passages))
  })
})

describe('splitTable', () => {
  const header = '| Code | Meaning |\n|---|---|'
  const rows = Array.from({ length: 40 }, (_, i) => `| code_${i} | What code ${i} means, in a sentence long enough to count. |`)
  const table = [header, ...rows].join('\n')

  it('cuts a long table into tables that each repeat the header and lose no row', () => {
    const pieces = splitTable(table, 600)
    assert.ok(pieces.length > 1)
    for (const piece of pieces) {
      assert.ok(piece.startsWith(header))
      assert.ok(piece.length <= 600)
    }
    assert.deepEqual(pieces.flatMap((piece) => piece.split('\n').slice(2)), rows)
  })

  it('leaves a short table and ordinary prose alone', () => {
    assert.deepEqual(splitTable(table, 100_000), [table])
    const prose = 'x'.repeat(5000)
    assert.deepEqual(splitTable(prose, 600), [prose])
  })

  it('gives each piece of a long table its own passage', () => {
    const passages = chunkPage({ title: 'Errors', url: 'https://example.com/docs/errors', text: `### Reason codes\n\n${table}` }, 600)
    assert.ok(passages.length > 1)
    assert.ok(passages.every((p) => p.text.startsWith(header) && p.heading === 'Errors > Reason codes'))
  })
})
