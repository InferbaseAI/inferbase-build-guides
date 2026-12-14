/**
 * Where the docs are read from, for building the index and for checking it: one definition, so the
 * check splits exactly the pages the build embedded.
 */
export function docsSource(): string {
  return process.env.DOCS_SOURCE_URL || 'https://inferbase.ai/llms-full.txt'
}

/** Which pages of the file to index, by Source URL; comma-separated. Empty indexes every page. */
export function docsPrefixes(): string[] {
  return (process.env.DOCS_SOURCE_PREFIX ?? 'https://inferbase.ai/docs,https://inferbase.ai/compare,https://inferbase.ai/solutions,https://inferbase.ai/dpa,https://inferbase.ai/subprocessors')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
}
