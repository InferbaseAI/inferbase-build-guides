import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import { IBM_Plex_Sans } from 'next/font/google'
import { appearanceScript } from '@/lib/appearance'
import './globals.css'

const sans = IBM_Plex_Sans({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-sans' })

export const metadata: Metadata = {
  title: `${process.env.PRODUCT_NAME || 'Inferbase'} ${process.env.ASSISTANT_NAME || 'Copilot'}`,
  description: 'Ask questions about the product. Answers come from the documentation, with sources.',
  robots: { index: false },
}

export const viewport: Viewport = { width: 'device-width', initialScale: 1 }

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={sans.variable} suppressHydrationWarning>
      <head>
        {/* The framing page's scheme and accent, set before the first paint (lib/appearance.ts). */}
        <script dangerouslySetInnerHTML={{ __html: appearanceScript }} />
      </head>
      <body className="font-sans">{children}</body>
    </html>
  )
}
