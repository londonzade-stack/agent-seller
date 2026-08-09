import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'

export interface ProAccessResult {
  ok: boolean
  plan: string
  status: string
  isComped: boolean
  reason?: string
}

// Detects a "column does not exist" failure from PostgREST (undefined_column is
// Postgres error code 42703), so a not-yet-applied migration degrades gracefully
// instead of denying access to everyone.
function isMissingColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  if (error.code === '42703') return true
  const message = (error.message || '').toLowerCase()
  return message.includes('is_comped') || message.includes('column')
}

// Server-side Pro entitlement check. Accepts an already-constructed Supabase
// client (the caller's RLS/user client) — does not build its own.
// Access is granted for comped accounts, or paid Pro plans that are currently
// active or trialing. status='none'/canceled/past_due are blocked.
export async function requireProAccess(
  supabase: SupabaseClient,
  userId: string,
): Promise<ProAccessResult> {
  // Widened so the fallback select (which has no is_comped) is assignable too.
  let data: { plan?: string | null; status?: string | null; is_comped?: boolean | null } | null = null
  let error: { code?: string; message?: string } | null = null

  const primary = await supabase
    .from('subscriptions')
    .select('plan, status, is_comped')
    .eq('user_id', userId)
    .single()
  data = primary.data
  error = primary.error

  // Deploy-ordering safety net: is_comped is added by migration 013. If the app
  // ships before that migration is applied, PostgREST rejects the whole select
  // with an undefined-column error — which would otherwise fail closed and lock
  // out every user, including paying Pro subscribers. Retry without the new
  // column and degrade to a plain plan+status check instead.
  if (error && isMissingColumnError(error)) {
    const fallback = await supabase
      .from('subscriptions')
      .select('plan, status')
      .eq('user_id', userId)
      .single()
    data = fallback.data
    error = fallback.error
  }

  if (error || !data) {
    return { ok: false, plan: 'basic', status: 'none', isComped: false, reason: 'No subscription found' }
  }

  const plan = data.plan || 'basic'
  const status = data.status || 'none'
  const isComped = data.is_comped === true

  const ok = isComped === true || (plan === 'pro' && (status === 'active' || status === 'trialing'))

  return { ok, plan, status, isComped, reason: ok ? undefined : 'Pro plan required' }
}

// Standard denial response for Pro-gated routes. Mirrors the existing routes'
// shape/status: { error: string } with HTTP 403. Message is overridable so each
// route keeps its own copy.
export function proAccessDeniedResponse(message = 'Pro plan required') {
  return NextResponse.json({ error: message }, { status: 403 })
}
