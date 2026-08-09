import { getStripe } from '@/lib/stripe'
import { sanitizeError } from '@/lib/logger'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import type { SupabaseClient } from '@supabase/supabase-js'

export const runtime = 'nodejs'

// Use a service-role client so webhook handler can write to any user's row
function getAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) {
    throw new Error('Missing Supabase environment variables for admin client')
  }
  return createSupabaseAdmin(url, serviceKey)
}

// Map any incoming Stripe subscription status to a value allowed by the DB
// CHECK constraint on subscriptions.status (none, trialing, active, canceled,
// past_due, paused). Any unknown/future Stripe status defaults to 'past_due'
// so we never write a value outside the allowed set (which would 500 and cause
// Stripe to retry the webhook forever).
function mapStripeStatus(status: string): string {
  switch (status) {
    case 'active':
      return 'active'
    case 'trialing':
      return 'trialing'
    case 'past_due':
      return 'past_due'
    case 'canceled':
      return 'canceled'
    case 'paused':
      return 'paused'
    case 'unpaid':
      return 'past_due'
    case 'incomplete':
      return 'past_due'
    case 'incomplete_expired':
      return 'past_due'
    default:
      return 'past_due'
  }
}

// Detects a "column does not exist" failure from PostgREST (undefined_column is
// Postgres error code 42703). Mirrors lib/entitlements.ts so that shipping this
// before migration 013 (is_comped) is applied degrades gracefully instead of
// stalling every billing webhook.
function isMissingColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  if (error.code === '42703') return true
  const message = (error.message || '').toLowerCase()
  return message.includes('is_comped') || message.includes('column')
}

// Shared pre-check for every handler that writes to a subscriptions row.
// Returns a Response the caller must return immediately when the event must NOT
// be applied, or null when it is safe to write.
//
//  - Comped / manually granted accounts are never mutated by Stripe events.
//  - When `staleSubscriptionId` is supplied, an event belonging to an old Stripe
//    subscription is ignored so it cannot clobber the current one. This is
//    deliberately opt-in — see the note on each caller.
//  - The lookup itself fails SAFE: if it errors we return 500 without writing
//    (so Stripe retries) instead of proceeding blind and overwriting a row we
//    were unable to read. Matches how every other DB failure here is handled.
async function guardSubscriptionWrite(
  supabase: SupabaseClient,
  customerId: string,
  eventLabel: string,
  staleSubscriptionId?: string | null,
): Promise<Response | null> {
  let { data: storedRow, error: guardError } = await supabase
    .from('subscriptions')
    .select('stripe_subscription_id, is_comped')
    .eq('stripe_customer_id', customerId)
    .maybeSingle()

  // Deploy-ordering safety net: retry without the not-yet-migrated column so the
  // stale-subscription guard (and the write itself) still work.
  if (guardError && isMissingColumnError(guardError)) {
    const fallback = await supabase
      .from('subscriptions')
      .select('stripe_subscription_id')
      .eq('stripe_customer_id', customerId)
      .maybeSingle()
    storedRow = fallback.data ? { ...fallback.data, is_comped: null } : null
    guardError = fallback.error
  }

  if (guardError) {
    sanitizeError(`Stripe webhook: guard lookup failed for ${eventLabel}`, guardError)
    return new Response(JSON.stringify({ error: 'Database read failed' }), { status: 500 })
  }

  if (storedRow?.is_comped === true) {
    sanitizeError(
      `Stripe webhook: skipping ${eventLabel} for comped account`,
      `customer=${customerId}`
    )
    return Response.json({ received: true })
  }

  if (
    staleSubscriptionId &&
    storedRow?.stripe_subscription_id &&
    storedRow.stripe_subscription_id !== staleSubscriptionId
  ) {
    sanitizeError(
      `Stripe webhook: skipping stale ${eventLabel} event`,
      `customer=${customerId} event_sub=${staleSubscriptionId} stored_sub=${storedRow.stripe_subscription_id}`
    )
    return Response.json({ received: true })
  }

  return null
}

export async function POST(req: Request) {
  try {
    const body = await req.text()
    const signature = req.headers.get('stripe-signature')

    if (!signature) {
      return new Response(JSON.stringify({ error: 'Missing stripe-signature header' }), {
        status: 400,
      })
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET
    if (!webhookSecret) {
      throw new Error('STRIPE_WEBHOOK_SECRET environment variable is not set')
    }

    const event = getStripe().webhooks.constructEvent(body, signature, webhookSecret)
    const supabase = getAdminClient()

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object
        const customerId =
          typeof session.customer === 'string'
            ? session.customer
            : session.customer?.id

        const subscriptionId =
          typeof session.subscription === 'string'
            ? session.subscription
            : session.subscription?.id

        if (customerId && subscriptionId) {
          // Guard: never let a checkout event mutate a comped/manually granted
          // account. No stale-subscription check here — a completed checkout
          // session legitimately introduces a NEW subscription id.
          const checkoutSkip = await guardSubscriptionWrite(
            supabase,
            customerId,
            'checkout.session.completed'
          )
          if (checkoutSkip) return checkoutSkip

          // Derive the status from Stripe instead of assuming 'active': a
          // session can complete while the subscription is still 'incomplete'
          // (payment not finalised), which must not read as a paid entitlement.
          // mapStripeStatus also covers the trial case — checkout with
          // trial_period_days starts as 'trialing', not 'active'.
          let checkoutStatus: string = 'active'
          try {
            const stripeSub = await getStripe().subscriptions.retrieve(subscriptionId)
            checkoutStatus = mapStripeStatus(stripeSub.status)
          } catch {
            // If we can't fetch the subscription, default to 'active'
          }

          // Ensure the subscription row is linked even if subscription.created
          // webhook arrives before the checkout route finishes upserting
          const { error: checkoutError } = await supabase
            .from('subscriptions')
            .update({
              stripe_subscription_id: subscriptionId,
              status: checkoutStatus,
            })
            .eq('stripe_customer_id', customerId)
          if (checkoutError) {
            sanitizeError('Stripe webhook: failed to update on checkout.session.completed', checkoutError)
            return new Response(JSON.stringify({ error: 'Database write failed' }), { status: 500 })
          }
        }
        break
      }

      case 'customer.subscription.created': {
        const subscription = event.data.object
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer.id

        // Guard: protect comped accounts.
        //
        // NOTE the deliberate difference from .updated/.deleted — there is NO
        // stale-subscription-id check here. On .created a stored id that differs
        // is the NORMAL case: a brand new subscription is replacing an old or
        // canceled one, so skipping on mismatch would silently drop every
        // resubscribe/plan re-purchase. Only is_comped short-circuits.
        const createdSkip = await guardSubscriptionWrite(
          supabase,
          customerId,
          'subscription.created'
        )
        if (createdSkip) return createdSkip

        // Extract plan and interval from subscription metadata (set during checkout)
        const createdMeta = subscription.metadata as Record<string, string> | undefined
        const createdPlan = createdMeta?.plan || 'basic'
        const createdInterval = createdMeta?.interval || 'month'

        // Extract period dates — cast through unknown for Stripe API version compatibility
        const subAny = subscription as unknown as Record<string, unknown>
        const itemAny = subscription.items.data[0] as unknown as Record<string, unknown> | undefined
        const rawStart = (subAny.current_period_start ?? itemAny?.current_period_start) as number | undefined
        const rawEnd = (subAny.current_period_end ?? itemAny?.current_period_end) as number | undefined
        const periodStart = rawStart ? new Date(rawStart * 1000).toISOString() : null
        const periodEnd = rawEnd ? new Date(rawEnd * 1000).toISOString() : null

        // Extract trial dates
        const rawTrialStart = subAny.trial_start as number | undefined
        const rawTrialEnd = subAny.trial_end as number | undefined
        const trialStart = rawTrialStart ? new Date(rawTrialStart * 1000).toISOString() : null
        const trialEnd = rawTrialEnd ? new Date(rawTrialEnd * 1000).toISOString() : null

        const { error: createError } = await supabase
          .from('subscriptions')
          .update({
            stripe_subscription_id: subscription.id,
            // Must go through mapStripeStatus: a subscription created in Stripe
            // status 'incomplete' (payment not completed / card needs action)
            // would otherwise land as 'active' and grant the plan before payment.
            status: mapStripeStatus(subscription.status),
            plan: createdPlan,
            billing_interval: createdInterval,
            current_period_start: periodStart,
            current_period_end: periodEnd,
            trial_start: trialStart,
            trial_end: trialEnd,
          })
          .eq('stripe_customer_id', customerId)
        if (createError) {
          sanitizeError('Stripe webhook: failed to update subscription on create', createError)
          return new Response(JSON.stringify({ error: 'Database write failed' }), { status: 500 })
        }
        break
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer.id

        // Guard: protect comped accounts and reject events from a stale/old
        // Stripe subscription clobbering the current one. Unlike .created, a
        // mismatching stored id here means the event belongs to a superseded
        // subscription, so it must not be applied.
        const updSkip = await guardSubscriptionWrite(
          supabase,
          customerId,
          'subscription.updated',
          subscription.id
        )
        if (updSkip) return updSkip

        const status = mapStripeStatus(subscription.status)

        // Extract plan and interval from subscription metadata
        const updatedMeta = subscription.metadata as Record<string, string> | undefined
        const updatedPlan = updatedMeta?.plan || undefined // only update if present
        const updatedInterval = updatedMeta?.interval || undefined

        const updSubAny = subscription as unknown as Record<string, unknown>
        const updItemAny = subscription.items.data[0] as unknown as Record<string, unknown> | undefined
        const updRawStart = (updSubAny.current_period_start ?? updItemAny?.current_period_start) as number | undefined
        const updRawEnd = (updSubAny.current_period_end ?? updItemAny?.current_period_end) as number | undefined
        const updatedPeriodStart = updRawStart ? new Date(updRawStart * 1000).toISOString() : null
        const updatedPeriodEnd = updRawEnd ? new Date(updRawEnd * 1000).toISOString() : null

        // Extract trial dates
        const updRawTrialStart = updSubAny.trial_start as number | undefined
        const updRawTrialEnd = updSubAny.trial_end as number | undefined
        const updTrialStart = updRawTrialStart ? new Date(updRawTrialStart * 1000).toISOString() : null
        const updTrialEnd = updRawTrialEnd ? new Date(updRawTrialEnd * 1000).toISOString() : null

        const updateData: Record<string, unknown> = {
          stripe_subscription_id: subscription.id,
          status,
          current_period_start: updatedPeriodStart,
          current_period_end: updatedPeriodEnd,
          trial_start: updTrialStart,
          trial_end: updTrialEnd,
        }
        if (updatedPlan) updateData.plan = updatedPlan
        if (updatedInterval) updateData.billing_interval = updatedInterval

        const { error: updateError } = await supabase
          .from('subscriptions')
          .update(updateData)
          .eq('stripe_customer_id', customerId)
        if (updateError) {
          sanitizeError('Stripe webhook: failed to update subscription', updateError)
          return new Response(JSON.stringify({ error: 'Database write failed' }), { status: 500 })
        }
        break
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer.id

        // Guard: protect comped accounts and reject stale/old subscription
        // deletions so an old subscription can't downgrade the current one.
        const delSkip = await guardSubscriptionWrite(
          supabase,
          customerId,
          'subscription.deleted',
          subscription.id
        )
        if (delSkip) return delSkip

        const { error: deleteError } = await supabase
          .from('subscriptions')
          .update({ status: 'canceled' })
          .eq('stripe_customer_id', customerId)
        if (deleteError) {
          sanitizeError('Stripe webhook: failed to cancel subscription', deleteError)
          return new Response(JSON.stringify({ error: 'Database write failed' }), { status: 500 })
        }
        break
      }

      case 'invoice.payment_succeeded': {
        const invoice = event.data.object
        const customerId =
          typeof invoice.customer === 'string'
            ? invoice.customer
            : invoice.customer?.id

        // Only flip to 'active' on a genuine renewal (subscription_cycle).
        // Other billing_reasons (e.g. subscription_create) race the trial/
        // subscription.created events and would wrongly turn 'trialing' users
        // 'active' — so leave the row as set by those handlers.
        if (customerId && invoice.billing_reason === 'subscription_cycle') {
          // Guard: a stray renewal invoice must not overwrite a comped account.
          const paySuccessSkip = await guardSubscriptionWrite(
            supabase,
            customerId,
            'invoice.payment_succeeded'
          )
          if (paySuccessSkip) return paySuccessSkip

          const { error: paySuccessError } = await supabase
            .from('subscriptions')
            .update({ status: 'active' })
            .eq('stripe_customer_id', customerId)
          if (paySuccessError) {
            sanitizeError('Stripe webhook: failed to update on payment success', paySuccessError)
            return new Response(JSON.stringify({ error: 'Database write failed' }), { status: 500 })
          }
        }
        break
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object
        const customerId =
          typeof invoice.customer === 'string'
            ? invoice.customer
            : invoice.customer?.id

        // An invoice only references a subscription when it was generated by one
        // (on this API version it hangs off invoice.parent.subscription_details).
        // One-off invoices carry none — in that case the stale check is skipped
        // and only the comped guard applies.
        const failedInvoiceSub = invoice.parent?.subscription_details?.subscription
        const failedSubscriptionId =
          typeof failedInvoiceSub === 'string'
            ? failedInvoiceSub
            : failedInvoiceSub?.id ?? null

        if (customerId) {
          // Guard: protect comped accounts, and don't let a failed invoice from
          // an OLD subscription mark the current subscription past_due.
          const payFailSkip = await guardSubscriptionWrite(
            supabase,
            customerId,
            'invoice.payment_failed',
            failedSubscriptionId
          )
          if (payFailSkip) return payFailSkip

          const { error: payFailError } = await supabase
            .from('subscriptions')
            .update({ status: 'past_due' })
            .eq('stripe_customer_id', customerId)
          if (payFailError) {
            sanitizeError('Stripe webhook: failed to update on payment failure', payFailError)
            return new Response(JSON.stringify({ error: 'Database write failed' }), { status: 500 })
          }
        }
        break
      }
    }

    return Response.json({ received: true })
  } catch (error) {
    sanitizeError('Stripe webhook error', error)
    return new Response(
      JSON.stringify({ error: 'Webhook handler failed' }),
      { status: 400 },
    )
  }
}
