import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { getStripe } from '@/lib/stripe'
import { sanitizeError } from '@/lib/logger'

function getAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) {
    throw new Error('Missing Supabase environment variables for admin client')
  }
  return createSupabaseAdmin(url, serviceKey)
}

const PLAN_CONFIG = {
  basic: {
    name: 'Emailligence Basic',
    description: 'Email management, automations, and analytics',
    monthly: 2000,  // $20.00/mo
    annual: 20000,  // $200.00/yr ($16.67/mo — 17% off)
  },
  pro: {
    name: 'Emailligence Pro',
    description: 'Everything in Basic + Web Search, Sales Outreach, Company Research',
    monthly: 4000,  // $40.00/mo
    annual: 40000,  // $400.00/yr ($33.33/mo — 17% off)
  },
} as const

export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    }

    // Parse plan and billing interval from request body
    let plan: 'basic' | 'pro' = 'basic'
    let interval: 'month' | 'year' = 'month'
    try {
      const body = await req.json()
      if (body.plan === 'pro') plan = 'pro'
      if (body.interval === 'year') interval = 'year'
    } catch {
      // No body or invalid JSON — default to basic monthly
    }

    const planConfig = PLAN_CONFIG[plan]
    const amount = interval === 'year' ? planConfig.annual : planConfig.monthly

    // Use admin client to bypass RLS for writes
    const admin = getAdminClient()

    // Look up existing subscription row
    const { data: subscription } = await admin
      .from('subscriptions')
      .select('stripe_customer_id, stripe_subscription_id, status, trial_start')
      .eq('user_id', user.id)
      .single()

    // Upgrade / plan-switch path: if the user already has an active or trialing
    // subscription, modify it in place rather than creating a second Checkout
    // session (which would double-bill them and grant a second free trial).
    if (
      subscription?.stripe_subscription_id &&
      (subscription.status === 'active' || subscription.status === 'trialing')
    ) {
      // The stored subscription can be stale (deleted in Stripe, wrong mode/key,
      // etc). Treat a failed retrieve as "no subscription to modify" and fall
      // through to the normal Checkout flow below rather than 500ing, so the
      // user is never stuck. Genuinely unexpected failures during the update
      // itself still return 500.
      const existingSub = await getStripe()
        .subscriptions.retrieve(subscription.stripe_subscription_id)
        .catch((error: unknown) => {
          sanitizeError(
            'Billing checkout: stored subscription unretrievable, falling back to new checkout',
            error,
          )
          return null
        })

      if (existingSub) {
        try {
          const existingItem = existingSub.items.data[0]

          // Create a Price backed by a NEW product named for the plan the user
          // is actually buying. Reusing the existing price.product id made a
          // Basic→Pro upgrade keep invoicing as "Emailligence Basic".
          // subscriptions.update's inline price_data only accepts an existing
          // `product` id (it has no product_data), hence the separate create.
          const newPrice = await getStripe().prices.create({
            currency: 'usd',
            unit_amount: amount,
            recurring: { interval },
            product_data: {
              name: `${planConfig.name}${interval === 'year' ? ' (Annual)' : ''}`,
            },
          })

          await getStripe().subscriptions.update(subscription.stripe_subscription_id, {
            items: [
              {
                id: existingItem.id,
                price: newPrice.id,
              },
            ],
            proration_behavior: 'create_prorations',
            metadata: { plan, interval },
          })

          return Response.json({ updated: true })
        } catch (error) {
          sanitizeError('Billing checkout: failed to update existing subscription', error)
          return new Response(
            JSON.stringify({ error: 'Failed to update subscription. Please try again.' }),
            { status: 500 },
          )
        }
      }
    }

    let stripeCustomerId = subscription?.stripe_customer_id

    // Create Stripe customer if one doesn't exist yet
    if (!stripeCustomerId) {
      const customer = await getStripe().customers.create({
        email: user.email,
        metadata: { supabase_user_id: user.id },
      })
      stripeCustomerId = customer.id

      // Upsert the customer ID — handles users who signed up before subscriptions table existed
      const { error: customerUpsertError } = await admin
        .from('subscriptions')
        .upsert(
          {
            user_id: user.id,
            stripe_customer_id: stripeCustomerId,
          },
          { onConflict: 'user_id' }
        )
      if (customerUpsertError) {
        sanitizeError('Billing checkout: failed to upsert stripe_customer_id', customerUpsertError)
        return new Response(
          JSON.stringify({ error: 'Checkout failed. Please try again.' }),
          { status: 500 },
        )
      }
    }

    // Determine the app URL for redirects
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'

    // Only first-time subscribers get the 14-day free trial. If the user has
    // trialed before (trial_start set) or has ever had a Stripe subscription,
    // omit the trial to prevent trial abuse.
    const hasTrialedBefore =
      !!subscription?.trial_start || !!subscription?.stripe_subscription_id

    // Create a Checkout session with plan-specific pricing
    const session = await getStripe().checkout.sessions.create({
      customer: stripeCustomerId,
      mode: 'subscription',
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: `${planConfig.name}${interval === 'year' ? ' (Annual)' : ''}`,
              description: planConfig.description,
            },
            unit_amount: amount,
            recurring: { interval },
          },
          quantity: 1,
        },
      ],
      subscription_data: {
        ...(hasTrialedBefore ? {} : { trial_period_days: 14 }),
        metadata: { plan, interval }, // Store plan and interval in Stripe subscription metadata
      },
      success_url: `${appUrl}/dashboard?billing=success`,
      cancel_url: `${appUrl}/dashboard?billing=canceled`,
    })

    // NOTE: plan/billing_interval are intentionally NOT written here. Writing
    // them before payment would let a user self-upgrade by abandoning checkout.
    // The subscription.created/updated webhook derives plan/interval from the
    // Stripe subscription metadata, so entitlement is set only after payment.

    return Response.json({ url: session.url })
  } catch (error) {
    sanitizeError('Billing checkout error', error)
    return new Response(
      JSON.stringify({ error: 'Checkout failed. Please try again.' }),
      { status: 500 },
    )
  }
}
