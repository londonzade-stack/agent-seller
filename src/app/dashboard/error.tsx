'use client'

import { useEffect } from 'react'
import { AlertCircle, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'

export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    // Log for debugging — never surfaced to the user
    console.error('Dashboard error boundary:', error)
  }, [error])

  return (
    <div className="flex-1 flex flex-col items-center justify-center min-h-screen p-6 bg-[#faf8f5] dark:bg-[#111113]">
      <div className="w-full max-w-md flex flex-col items-center text-center">
        <div className="w-12 h-12 rounded-lg bg-amber-500/10 flex items-center justify-center mb-4">
          <AlertCircle className="h-6 w-6 text-amber-500" />
        </div>
        <h2 className="text-lg font-semibold text-stone-800 dark:text-zinc-100">
          Something went wrong
        </h2>
        <p className="text-sm text-stone-500 dark:text-zinc-400 mt-2">
          We hit an unexpected problem loading this page. Your data is safe — try again, and if it
          keeps happening, refresh the page or contact support.
        </p>
        {error.digest && (
          <p className="text-xs text-stone-400 dark:text-zinc-600 mt-3 font-mono">
            Reference: {error.digest}
          </p>
        )}
        <div className="flex items-center gap-2 mt-6">
          <Button
            onClick={reset}
            className="bg-zinc-900 dark:bg-white text-white dark:text-black hover:bg-zinc-800 dark:hover:bg-zinc-200"
          >
            <RotateCcw className="h-4 w-4 mr-2" />
            Try again
          </Button>
          <Button
            variant="outline"
            onClick={() => { window.location.href = '/dashboard' }}
            className="border-zinc-200 dark:border-white/10"
          >
            Back to dashboard
          </Button>
        </div>
      </div>
    </div>
  )
}
