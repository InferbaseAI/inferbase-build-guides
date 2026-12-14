import { indexInfo } from '@/lib/retrieval'

/**
 * What the deployed index is: when it was built, from where, and a fingerprint of its passages.
 * Nothing of the passages themselves. `npm run index:check -- --deployed <origin>` reads it to tell
 * whether this deployment still answers from the docs as they are today.
 */
export function GET() {
  try {
    return Response.json(indexInfo(), { headers: { 'Cache-Control': 'no-store' } })
  } catch {
    return Response.json({ error: 'There is no index. Run `npm run index`.' }, { status: 503 })
  }
}
