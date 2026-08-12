import { createClient } from '@/lib/supabase/server'
import { unsubscribeFromEmail } from '@/lib/email/unified'
import { sanitizeError } from '@/lib/logger'
import { requireProAccess, proAccessDeniedResponse } from '@/lib/entitlements'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // Pro access check (paid & active/trialing, or comped)
    const access = await requireProAccess(supabase, user.id)
    if (!access.ok) {
      return proAccessDeniedResponse()
    }

    const { emailId } = await request.json()

    if (!emailId || typeof emailId !== 'string') {
      return Response.json({ error: 'emailId is required' }, { status: 400 })
    }

    const result = await unsubscribeFromEmail(user.id, emailId)

    return Response.json(result)
  } catch (error) {
    sanitizeError('unsubscribe', error)
    return Response.json(
      { success: false, error: 'Failed to unsubscribe' },
      { status: 500 }
    )
  }
}
