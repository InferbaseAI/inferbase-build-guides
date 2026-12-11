'use client'

import { useEffect } from 'react'
import { APPEARANCE, applyAppearance } from './appearance'

/** Follows the framing page's appearance while the frame is open (lib/appearance.ts). Only the page
 *  that frames us is heard. Its origin is not checked: the message can only set a scheme and three
 *  validated colors, which that page could equally put on the frame's URL. */
export function useParentAppearance() {
  useEffect(() => {
    if (window.parent === window) return
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return
      const data = event.data as Record<string, unknown> | null
      if (data?.type === APPEARANCE) applyAppearance(document.documentElement, data)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
}
