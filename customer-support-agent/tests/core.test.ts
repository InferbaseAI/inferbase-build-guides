import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { citedNumbers, normalizeCitations } from '../lib/citations'
import { isGuardrailRefusal, readChunk } from '../lib/events'
import { checkLimits, MemoryLimiter } from '../lib/rate-limit'
import { identifiers, queryText, withIdentifierHits, withRareWordLift, type IndexedPassage } from '../lib/retrieval'
import { appearanceScript, hslComponents, readAppearance } from '../lib/appearance'
import { validateTurns } from '../lib/validate'
import { normalize, topK } from '../lib/vector'

describe('readChunk: the Inferbase events on an OpenAI-shaped stream', () => {
  it('reads the routing event, content, usage and errors', () => {
    assert.deepEqual(readChunk({ object: 'routing', model: 'm', task: 'coding' }), { type: 'routing', routing: { model: 'm', task: 'coding' } })
    assert.deepEqual(readChunk({ object: 'chat.completion.chunk', choices: [{ delta: { content: 'Hi' } }] }), { type: 'delta', text: 'Hi' })
    assert.deepEqual(readChunk({ object: 'usage', usage: { cost_micros: 12 } }), { type: 'usage', usage: { cost_micros: 12 } })
    assert.deepEqual(readChunk({ object: 'error', error: { message: 'no' } }), { type: 'error', message: 'no' })
    assert.equal(readChunk({ object: 'chat.completion.chunk', choices: [{ delta: {} }] }), null)
  })
})

describe('validateTurns', () => {
  const limits = { maxChars: 10, maxTurns: 2 }
  it('accepts alternating turns ending with a question', () => {
    assert.equal(validateTurns([{ role: 'user', content: 'hi' }], limits).ok, true)
  })
  it('refuses a system turn, a long message, an assistant last turn and a long conversation', () => {
    assert.equal(validateTurns([{ role: 'system', content: 'x' }], limits).ok, false)
    assert.equal(validateTurns([{ role: 'user', content: 'x'.repeat(11) }], limits).ok, false)
    assert.equal(validateTurns([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }], limits).ok, false)
    const long = Array.from({ length: 5 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }))
    assert.equal(validateTurns(long, limits).ok, false)
  })
  it('carries an answer\'s lookups back on assistant turns only, within the caps', () => {
    const lookups = [{ name: 'api_keys', result: '[{"name":"web-app"}]' }]
    const ok = validateTurns([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', lookups }, { role: 'user', content: 'c' }], limits)
    assert.equal(ok.ok, true)
    if (ok.ok) assert.deepEqual(ok.turns[1].lookups, lookups)
    const onUser = validateTurns([{ role: 'user', content: 'a', lookups }], limits)
    assert.equal(onUser.ok, false)
    const badName = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', lookups: [{ name: '../x', result: '' }] }, { role: 'user', content: 'c' }]
    assert.equal(validateTurns(badName, limits).ok, false)
    const tooBig = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', lookups: [{ name: 'api_keys', result: 'x'.repeat(8001) }] }, { role: 'user', content: 'c' }]
    assert.equal(validateTurns(tooBig, limits).ok, false)
    const tooMany = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', lookups: Array(7).fill(lookups[0]) }, { role: 'user', content: 'c' }]
    assert.equal(validateTurns(tooMany, limits).ok, false)
  })
})

describe('checkLimits', () => {
  it('allows up to the per-minute limit, then refuses until the window passes', () => {
    const limiter = new MemoryLimiter()
    const limits = { perMinute: 2, perDay: 100 }
    assert.equal(checkLimits(limiter, 'ip', limits, 0).ok, true)
    assert.equal(checkLimits(limiter, 'ip', limits, 1).ok, true)
    assert.equal(checkLimits(limiter, 'ip', limits, 2).ok, false)
    assert.equal(checkLimits(limiter, 'ip', limits, 60_001).ok, true)
    assert.equal(checkLimits(limiter, 'other', limits, 2).ok, true)
  })
})

describe('topK', () => {
  it('ranks by cosine similarity', () => {
    const vectors = [[1, 0], [0, 1], [1, 1]].map(normalize)
    assert.deepEqual(topK(normalize([1, 0.1]), vectors, 2).map((h) => h.index), [0, 2])
  })
})

describe('isGuardrailRefusal', () => {
  it('is a guardrail refusal only when the API says so', () => {
    assert.equal(isGuardrailRefusal(403, 'The input was refused by the guardrail: it looks like a prompt injection.'), true)
    assert.equal(isGuardrailRefusal(403, "Model 'x' is not in this key's model pool"), false)
    assert.equal(isGuardrailRefusal(500, 'guardrail provider failed'), false)
  })
})

describe('queryText', () => {
  it('puts the task in front of a question for Qwen3-Embedding, and no task for other models', () => {
    const q = 'How do I create embeddings?'
    assert.match(queryText('qwen3-embedding-0-6b', q, 'Acme'), /^Instruct: .+\nQuery: How do I create embeddings\?$/)
    assert.equal(queryText('text-embedding-3-small', q, 'Acme'), q)
  })

  it('names the product where the visitor says you or your', () => {
    assert.equal(queryText('m', 'Who are your competitors?', 'Acme'), "Who are Acme's competitors?")
    assert.equal(queryText('m', 'Do you train on my data? Is it yours?', 'Acme'), "Do Acme train on my data? Is it Acme's?")
    assert.equal(queryText('m', 'Can I use my own key? Is youth young?', 'Acme'), 'Can I use my own key? Is youth young?')
  })
})

describe('normalizeCitations', () => {
  it('turns a model\'s native citations into [n], and leaves [n] and other brackets alone', () => {
    assert.equal(normalizeCitations('Yes【1†L1-L4】【5†L2】. No【2】.'), 'Yes[1][5]. No[2].')
    assert.equal(normalizeCitations('Already [3], and 【a note】.'), 'Already [3], and 【a note】.')
  })
})

describe('citedNumbers: only the pages an answer cites are listed under it', () => {
  it('reads [n] runs and native citations, and nothing from a refusal', () => {
    assert.deepEqual([...citedNumbers('Routing picks per request [1][3]. See also 【2†L4】.')].sort(), [1, 2, 3])
    assert.equal(citedNumbers('I can only help with questions about Inferbase.').size, 0)
  })
})

describe('appearance: what a framing page may set', () => {
  it('reads a scheme and colors, and drops anything that is not one', () => {
    assert.equal(hslComponents('262,83,58'), '262 83% 58%')
    assert.equal(hslComponents('219.5,96,39'), '219.5 96% 39%')
    for (const bad of ['red', '262 83% 58%', '400,10,10', '10,101,10', '1,2', '1,2,3;x', 'url(x),1,2', 12, null]) {
      assert.equal(hslComponents(bad), null)
    }
    assert.deepEqual(readAppearance({ scheme: 'dark', primary: '262,83,58', primary_strong: 'x', other: '1,2,3' }), {
      scheme: 'dark',
      variables: { '--primary': '262 83% 58%' },
    })
    assert.equal(readAppearance({ scheme: 'sepia' }).scheme, null)
  })

  it('the head script applies the same reading from the URL', () => {
    const run = new Function('document', 'location', appearanceScript)
    const cases: Record<string, string>[] = [
      { scheme: 'light', primary: '262,83,58', primary_foreground: '0,0,100', primary_strong: 'javascript:1' },
      { scheme: 'sepia', primary: '400,1,1', primary_strong: '219.5,96,39', embed: '1' },
      {},
    ]
    for (const fields of cases) {
      const set: Record<string, string> = {}
      const attributes: Record<string, string> = {}
      const root = { setAttribute: (k: string, v: string) => (attributes[k] = v), style: { setProperty: (k: string, v: string) => (set[k] = v) } }
      run({ documentElement: root }, { search: `?${new URLSearchParams(fields)}` })
      const expected = readAppearance(fields)
      assert.deepEqual(set, expected.variables)
      assert.deepEqual(attributes, expected.scheme ? { 'data-scheme': expected.scheme } : {})
    }
  })
})

describe('identifiers: a question that quotes a code is answered by the passage that spells it', () => {
  const passage = (text: string): IndexedPassage => ({ id: text, title: 'T', url: 'https://example.com/docs', heading: 'T', text, embedding: [] })
  const passages = [passage('How routing works.'), passage('max_tokens is a field.'), passage('| `provider_key_unusable` | the key was rejected |'), passage('max_tokens again.')]
  const nearest = [{ index: 0, score: 0.9 }, { index: 1, score: 0.8 }]

  it('finds codes, fields and headers, and nothing in plain words', () => {
    assert.deepEqual(identifiers('I got provider_key_unusable and X-Inferbase-Model, with max_tokens set'), ['provider_key_unusable', 'x-inferbase-model', 'max_tokens'])
    assert.deepEqual(identifiers('What is a routing policy? Is it well-known?'), [])
  })

  it('puts the passage that spells the rarest identifier first and keeps the count', () => {
    const hits = withIdentifierHits('error provider_key_unusable with max_tokens', passages, nearest)
    assert.deepEqual(hits.map((h) => h.index), [2, 1])
  })

  it('changes nothing for a question with no identifier, or one no passage spells', () => {
    assert.deepEqual(withIdentifierHits('How does routing work?', passages, nearest), nearest)
    assert.deepEqual(withIdentifierHits('What is no_such_code?', passages, nearest), nearest)
  })
})

describe('withRareWordLift: a word few passages use says which page is meant', () => {
  const passage = (heading: string, text: string): IndexedPassage => ({ id: heading, title: heading, url: `https://example.com/${heading}`, heading, text, embedding: [] })
  const passages = [
    ...Array.from({ length: 8 }, (_, i) => passage(`Compare ${i}`, 'How the gateway differs from the other gateway.')),
    passage('Subprocessors', 'The third parties that process data for the gateway.'),
  ]
  const scores = passages.map((_, index) => ({ index, score: index === 8 ? 0.65 : 0.7 }))
  it('lifts the passage that uses the rare word past nearer ones', () => {
    assert.equal(withRareWordLift('Who are your subprocessors?', passages, scores)[0].index, 8)
  })
  it('leaves the order alone when every word of the question is common or unknown', () => {
    assert.deepEqual(withRareWordLift('How does the gateway differ?', passages, scores), scores)
  })
})
