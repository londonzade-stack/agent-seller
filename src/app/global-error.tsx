'use client'

import { useEffect } from 'react'
import './globals.css'

// global-error replaces the root layout when it renders, so it MUST render
// its own <html> and <body> tags (Next.js requirement).
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    // Log for debugging — never surfaced to the user
    console.error('Global error boundary:', error)
  }, [error])

  return (
    <html lang="en" suppressHydrationWarning>
      <body className="antialiased">
        {/* ThemeProvider is gone at this point — re-apply the stored theme class */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem('theme');if(t==='dark'||!t||(t==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches)){document.documentElement.classList.add('dark')}}catch(e){}`,
          }}
        />
        <div className="min-h-screen flex flex-col items-center justify-center p-6 bg-[#faf8f5] dark:bg-[#111113]">
          <div className="w-full max-w-md flex flex-col items-center text-center">
            <div className="w-12 h-12 rounded-lg bg-red-500/10 flex items-center justify-center mb-4">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-6 w-6 text-red-500"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
            <h2 className="text-lg font-semibold text-stone-800 dark:text-zinc-100">
              Something went wrong
            </h2>
            <p className="text-sm text-stone-500 dark:text-zinc-400 mt-2">
              Agent ran into an unexpected problem. Your data is safe — try again, and if it keeps
              happening, reload the page or contact support.
            </p>
            {error.digest && (
              <p className="text-xs text-stone-400 dark:text-zinc-600 mt-3 font-mono">
                Reference: {error.digest}
              </p>
            )}
            <div className="flex items-center gap-2 mt-6">
              <button
                onClick={reset}
                className="inline-flex items-center justify-center h-9 px-4 rounded-md text-sm font-medium bg-zinc-900 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-colors cursor-pointer"
              >
                Try again
              </button>
              <button
                onClick={() => { window.location.href = '/' }}
                className="inline-flex items-center justify-center h-9 px-4 rounded-md text-sm font-medium border border-zinc-200 dark:border-white/10 text-stone-700 dark:text-zinc-300 hover:bg-stone-100 dark:hover:bg-zinc-800/60 transition-colors cursor-pointer"
              >
                Go home
              </button>
            </div>
          </div>
        </div>
      </body>
    </html>
  )
}
