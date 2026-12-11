/** The appearance a framing page may hand the assistant, so it matches the page it sits in: the
 *  color scheme and the three accent tokens. Two ways in, one wire form:
 *
 *  - on the frame's URL, read before the first paint (`appearanceScript`, in the document head):
 *    `?scheme=dark&primary=262,83,58&primary_strong=262,83,48&primary_foreground=0,0,100`
 *  - as a message from the framing page, for a change made while the frame is open
 *    (`{ type: 'inferbase:appearance', scheme, primary, primary_strong, primary_foreground }`).
 *
 *  A color is three numbers, "hue,saturation,lightness". Anything else is ignored, so nothing a
 *  page sends reaches a style as text. Every field is optional: what is left out keeps the theme in
 *  app/globals.css. */

export const APPEARANCE = 'inferbase:appearance'

/** Wire name -> the CSS variable it sets. A new themeable token is one more line. */
export const COLOR_TOKENS: Record<string, string> = {
  primary: '--primary',
  primary_strong: '--primary-strong',
  primary_foreground: '--primary-foreground',
}

const SCHEMES = ['light', 'dark']
const COLOR = /^(\d{1,3}(?:\.\d+)?),(\d{1,3}(?:\.\d+)?),(\d{1,3}(?:\.\d+)?)$/

/** "262,83,58" as the HSL components a token holds ("262 83% 58%"), or null when it is not a color. */
export function hslComponents(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = COLOR.exec(value)
  if (!match) return null
  const [h, s, l] = [Number(match[1]), Number(match[2]), Number(match[3])]
  return h <= 360 && s <= 100 && l <= 100 ? `${h} ${s}% ${l}%` : null
}

/** What a set of fields asks for: the scheme and the variables to set. Invalid fields are dropped. */
export function readAppearance(fields: Record<string, unknown>): { scheme: string | null; variables: Record<string, string> } {
  const variables: Record<string, string> = {}
  for (const [name, token] of Object.entries(COLOR_TOKENS)) {
    const color = hslComponents(fields[name])
    if (color) variables[token] = color
  }
  const scheme = typeof fields.scheme === 'string' && SCHEMES.includes(fields.scheme) ? fields.scheme : null
  return { scheme, variables }
}

export function applyAppearance(root: HTMLElement, fields: Record<string, unknown>) {
  const { scheme, variables } = readAppearance(fields)
  if (scheme) root.setAttribute('data-scheme', scheme)
  for (const [token, color] of Object.entries(variables)) root.style.setProperty(token, color)
}

/** The same reading, for the document head: it runs before the first paint, so the frame never shows
 *  the default colors first. Written out on its own (a built function cannot be printed into a page:
 *  the build renames what it calls); tests/core.test.ts holds it to `readAppearance`. */
export const appearanceScript = `(function(){try{var tokens=${JSON.stringify(COLOR_TOKENS)},schemes=${JSON.stringify(SCHEMES)},color=${COLOR},root=document.documentElement;new URLSearchParams(location.search).forEach(function(value,name){if(name==='scheme'){if(schemes.indexOf(value)>=0)root.setAttribute('data-scheme',value);return}var m=tokens[name]&&color.exec(value);if(m&&+m[1]<=360&&+m[2]<=100&&+m[3]<=100)root.style.setProperty(tokens[name],+m[1]+' '+ +m[2]+'% '+ +m[3]+'%')})}catch(e){}})();`
