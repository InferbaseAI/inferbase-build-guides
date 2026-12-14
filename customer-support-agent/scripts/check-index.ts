/**
 * Is the index older than the docs? Fetches the docs source, splits it exactly as `npm run index`
 * does, and compares the passages' fingerprint with the index's. No embedding call, so it costs
 * nothing and needs no API key. Exits 1 when they differ.
 *
 *   npm run index:check                                   # the local data/index.json
 *   npm run index:check -- --deployed https://your-app    # what a deployment answers from (GET /api/index)
 *
 * Run it on a schedule against the deployment (.github/workflows/index-freshness.yml does, daily):
 * docs change when the docs site deploys, not when this app does, so nothing else would notice.
 */
import fs from 'node:fs'
import path from 'node:path'
import { chunkPage, parseLlmsFull, passagesHash } from '../lib/docs'
import type { DocsIndex, IndexInfo } from '../lib/retrieval'
import { docsPrefixes, docsSource } from '../lib/docs-source'

async function current(): Promise<{ passages: number; hash: string }> {
  const source = docsSource()
  const response = await fetch(source)
  if (!response.ok) throw new Error(`${source} answered ${response.status}`)
  const passages = parseLlmsFull(await response.text(), docsPrefixes()).flatMap((page) => chunkPage(page))
  if (passages.length === 0) throw new Error(`No pages in scope in ${source}`)
  return { passages: passages.length, hash: passagesHash(passages) }
}

async function indexed(deployed: string | undefined): Promise<IndexInfo> {
  if (deployed) {
    const url = new URL('/api/index', deployed)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)
    return (await response.json()) as IndexInfo
  }
  const file = path.join(process.cwd(), 'data', 'index.json')
  if (!fs.existsSync(file)) throw new Error('data/index.json is missing. Run `npm run index`.')
  const index = JSON.parse(fs.readFileSync(file, 'utf8')) as DocsIndex
  return { builtAt: index.builtAt, model: index.model, source: index.source, passages: index.passages.length, hash: passagesHash(index.passages) }
}

async function main() {
  const flag = process.argv.indexOf('--deployed')
  const deployed = flag === -1 ? undefined : process.argv[flag + 1]
  if (flag !== -1 && !deployed) throw new Error('--deployed needs the origin of the deployment, e.g. https://your-app')
  const [docs, index] = await Promise.all([current(), indexed(deployed)])
  const where = deployed ? `The index at ${deployed}` : 'data/index.json'
  if (docs.hash === index.hash) {
    console.log(`${where} is current: ${index.passages} passages, built ${index.builtAt}.`)
    return
  }
  console.error(
    `${where} is older than the docs: built ${index.builtAt} with ${index.passages} passages, and the docs now make ${docs.passages}. ` +
      'Run `npm run index`, then `npm run eval`, then deploy.',
  )
  process.exit(1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(2)
})
