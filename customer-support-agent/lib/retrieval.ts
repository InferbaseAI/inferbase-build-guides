import fs from 'node:fs'
import path from 'node:path'
import { config } from './config'
import { passagesHash, type Passage } from './docs'
import { inferbase } from './inferbase'
import { normalize, topK } from './vector'

export interface IndexedPassage extends Passage {
  embedding: number[]
}

export interface DocsIndex {
  /** The embedding model that built the index. Queries must use the same one, so it is pinned
   *  here rather than re-resolved: `auto` could pick a different model on another day. */
  model: string
  builtAt: string
  source: string
  passages: IndexedPassage[]
}

export interface Source {
  n: number
  title: string
  heading: string
  url: string
  score: number
}

const INDEX_PATH = path.join(process.cwd(), 'data', 'index.json')
let cached: DocsIndex | null = null

export function loadIndex(): DocsIndex {
  if (cached) return cached
  if (!fs.existsSync(INDEX_PATH)) {
    throw new Error('data/index.json is missing. Run `npm run index` to build it from your docs.')
  }
  cached = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8')) as DocsIndex
  return cached
}

export interface IndexInfo {
  builtAt: string
  model: string
  source: string
  passages: number
  /** `passagesHash` of what the index holds: equal to the docs' own when the index is current. */
  hash: string
}

let info: IndexInfo | null = null

/** What the index is, without its contents: when it was built and a fingerprint of its passages. */
export function indexInfo(index: DocsIndex = loadIndex()): IndexInfo {
  if (info && index === cached) return info
  const described = {
    builtAt: index.builtAt,
    model: index.model,
    source: index.source,
    passages: index.passages.length,
    hash: passagesHash(index.passages),
  }
  if (index === cached) info = described
  return described
}

/**
 * The text embedded for a question (the model answering still sees the visitor's own words).
 *
 * A visitor says "you": "Who are your competitors?" means the product's competitors, but an
 * embedding has no idea who "you" is, and that question found the catalog's model-comparison
 * pages instead of the comparisons. Naming the product in its place ("Who are Inferbase's
 * competitors?") ranks them first. Measured on 29 questions: 27 -> 29 in the top 6, none worse.
 *
 * Instruction-tuned embedding models also expect a query to carry
 * the task in front of it, while passages are embedded bare: Qwen3-Embedding's model card asks
 * for `Instruct: <task>\nQuery: <question>`, and without it short questions drift toward any
 * passage that shares a word ("Do you train on my data?" found the catalog's "training cutoff"
 * fields instead of the privacy section). Other models get the question as is.
 */
export function queryText(model: string, question: string, productName: string): string {
  const named = question
    .replace(/\byours?\b/gi, `${productName}'s`)
    .replace(/\byou\b/gi, productName)
  if (/qwen3-embedding/i.test(model)) {
    return `Instruct: Given a question about a product, retrieve documentation passages that answer it\nQuery: ${named}`
  }
  return named
}

/**
 * The identifiers a question quotes: an error code, a field, a header (`provider_key_unusable`,
 * `max_tokens`, `X-Inferbase-Model`). An embedding places a code near every other code, so the
 * passage that defines the one asked about is found by its spelling instead.
 */
export function identifiers(question: string): string[] {
  const found = question.match(/\b[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*_[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*\b|\bX-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\b/g) ?? []
  return [...new Set(found.map((term) => term.toLowerCase()))]
}

/** How many passages an identifier may bring in ahead of the nearest ones. */
const IDENTIFIER_PASSAGES = 2

/**
 * `hits` with the passages that spell one of the question's identifiers placed first (the rarest
 * identifier first: a code in one passage says more than a field in forty), and the same length.
 */
export function withIdentifierHits(question: string, passages: IndexedPassage[], hits: { index: number; score: number }[]): { index: number; score: number }[] {
  const terms = identifiers(question)
  if (terms.length === 0) return hits
  const lowered = passages.map((p) => p.text.toLowerCase())
  const exact = terms
    .map((term) => lowered.flatMap((text, index) => (text.includes(term) ? [index] : [])))
    .filter((matches) => matches.length > 0)
    .sort((a, b) => a.length - b.length)
    .flat()
  const first = [...new Set(exact)].slice(0, IDENTIFIER_PASSAGES).map((index) => hits.find((h) => h.index === index) ?? { index, score: 1 })
  return [...first, ...hits.filter((h) => !first.some((f) => f.index === h.index))].slice(0, hits.length)
}

/** A word of a question or a passage: letters and digits, three or more, lowercased. */
const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []

/** A word is rare when at most this share of the passages (and at least `RARE_MIN`) use it. */
const RARE_SHARE = 0.03
const RARE_MIN = 5
/** What a passage gains per rare word of the question it uses, in its text and, worth more, in its heading (its page and section names). */
const RARE_IN_TEXT = 0.05
const RARE_IN_HEADING = 0.1

let wordSets: { of: IndexedPassage[]; text: Set<string>[]; heading: Set<string>[] } | null = null

/**
 * `scores` with a lift for the passages that use a rare word of the question. Nearness alone loses a
 * short question to the wrong page: "Who are your subprocessors?" sat nearest six comparison passages
 * that say "Inferbase" often, with the Subprocessors page seventh. A word few passages use (the name
 * of a document, a feature, a code) says which page is meant; a word most passages use says nothing
 * and lifts nothing.
 */
export function withRareWordLift(question: string, passages: IndexedPassage[], scores: { index: number; score: number }[]): { index: number; score: number }[] {
  if (!wordSets || wordSets.of !== passages) {
    wordSets = { of: passages, text: passages.map((p) => new Set(words(p.text))), heading: passages.map((p) => new Set(words(p.heading))) }
  }
  const sets = wordSets
  const most = Math.max(RARE_MIN, Math.floor(passages.length * RARE_SHARE))
  const rare = [...new Set(words(question))].filter((word) => {
    const used = sets.text.reduce((n, set, i) => n + (set.has(word) || sets.heading[i].has(word) ? 1 : 0), 0)
    return used > 0 && used <= most
  })
  if (rare.length === 0) return scores
  return scores
    .map(({ index, score }) => ({
      index,
      score: score + rare.reduce((lift, word) => lift + (sets.text[index].has(word) ? RARE_IN_TEXT : 0) + (sets.heading[index].has(word) ? RARE_IN_HEADING : 0), 0),
    }))
    .sort((a, b) => b.score - a.score)
}

/** The passages most relevant to `question`, numbered for citation as [1], [2], ... */
export async function retrieve(question: string, k: number): Promise<{ passages: IndexedPassage[]; sources: Source[] }> {
  const index = loadIndex()
  const response = await inferbase().embeddings.create({ model: index.model, input: queryText(index.model, question, config.productName) })
  const query = normalize(response.data[0].embedding)
  const hits = withIdentifierHits(
    question,
    index.passages,
    withRareWordLift(
      question,
      index.passages,
      topK(
        query,
        index.passages.map((p) => p.embedding),
        index.passages.length,
      ),
    ).slice(0, k),
  )
  const passages = hits.map((hit) => index.passages[hit.index])
  // One source per page, in first-hit order, so a page cited twice is listed once.
  const sources: Source[] = []
  hits.forEach((hit, i) => {
    const p = passages[i]
    if (!sources.some((s) => s.url === p.url && s.heading === p.heading)) {
      sources.push({ n: sources.length + 1, title: p.title, heading: p.heading, url: p.url, score: hit.score })
    }
  })
  return { passages, sources }
}
