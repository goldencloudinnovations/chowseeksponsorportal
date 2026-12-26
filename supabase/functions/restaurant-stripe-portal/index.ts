import { withSupabase } from 'npm:@supabase/server';
import Stripe from 'npm:stripe@22.4.0';
import { corsHeaders, json } from '../_shared/cors.ts';
import { requireRestaurantOwner } from '../_shared/portal_auth.ts';

const stripeKey = Deno.env.get('RESTAURANT_STRIPE_API_KEY');
if (!stripeKey) throw new Error('RESTAURANT_STRIPE_API_KEY is required.');
const stripe = new Stripe(stripeKey, { apiVersion: '2026-07-29.dahlia' });

type UsageRow = {
  queue_id: string;
  sponsored_result_id: string;
  app_session_id: string;
  restaurant_id: string;
  viewed_at: string;
  stripe_customer_id: string;
};

function formatUsd(cents: number): string {
  return `$${((cents || 0) / 100).toFixed(2)}`;
}

async function ensureRestaurantPortalConfiguration(admin: any, configuredId: string | null): Promise<string> {
  if (configuredId) {
    try {
      await stripe.billingPortal.configurations.update(configuredId, {
        features: {
          invoice_history: { enabled: true },
          payment_method_update: { enabled: true },
          subscription_cancel: { enabled: false },
        },
      });
      return configuredId;
    } catch {
      // Fall through to find or recreate configuration.
    }
  }

  const configurations = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  let configuration = configurations.data.find((item) =>
    item.metadata?.chowseek_product === 'restaurant_sponsorship'
  );

  if (configuration) {
    configuration = await stripe.billingPortal.configurations.update(configuration.id, {
      features: {
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true },
        subscription_cancel: { enabled: false },
      },
    });
  } else {
    configuration = await stripe.billingPortal.configurations.create({
      name: 'Chowseek restaurant sponsorship',
      default_return_url: Deno.env.get('PORTAL_URL') ?? 'https://sponsor.chowseek.com/',
      metadata: { chowseek_product: 'restaurant_sponsorship' },
      features: {
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true },
        subscription_cancel: { enabled: false },
      },
    });
  }

  const { error } = await admin.rpc('restaurant_billing_set_config', {
    p_portal_configuration_id: configuration.id,
  });
  if (error) throw error;
  return configuration.id;
}

async function flushRestaurantUsage(admin: any, restaurantId: string, meterEventName: string): Promise<number> {
  let totalReported = 0;
  for (let batch = 0; batch < 25; batch++) {
    const { data: rows, error: claimError } = await admin.rpc(
      'restaurant_billing_claim_usage_for_restaurant',
      { p_restaurant_id: restaurantId, p_limit: 200 },
    );
    if (claimError) throw claimError;
    const usageRows = (rows ?? []) as UsageRow[];
    if (!usageRows.length) break;

    const succeeded: string[] = [];
    const failed: Array<{ id: string; message: string }> = [];

    for (let offset = 0; offset < usageRows.length; offset += 10) {
      const chunk = usageRows.slice(offset, offset + 10);
      const results = await Promise.all(chunk.map(async (row) => {
        try {
          await stripe.billing.meterEvents.create(
            {
              event_name: meterEventName,
              payload: {
                stripe_customer_id: row.stripe_customer_id,
                value: '1',
              },
              identifier: `chowseek_imp_${row.queue_id}`,
              timestamp: Math.floor(new Date(row.viewed_at).getTime() / 1000),
            },
            { idempotencyKey: `chowseek_meter_${row.queue_id}` },
          );
          return { id: row.queue_id, ok: true as const };
        } catch (error) {
          return {
            id: row.queue_id,
            ok: false as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }));
      for (const result of results) {
        if (result.ok) succeeded.push(result.id);
        else failed.push({ id: result.id, message: result.message });
      }
    }

    if (succeeded.length) {
      const { error } = await admin.rpc('restaurant_billing_complete_usage', { p_ids: succeeded });
      if (error) throw error;
      totalReported += succeeded.length;
    }
    if (failed.length) {
      const message = failed.map((item) => item.message).join('; ').slice(0, 500);
      await admin.rpc('restaurant_billing_release_usage', {
        p_ids: failed.map((item) => item.id),
        p_error: message,
      });
      throw new Error('Could not sync recent impression usage before canceling. Try again in a moment.');
    }
    if (usageRows.length < 200) break;
  }
  return totalReported;
}

async function handleCancel(admin: any, restaurant: any, config: any) {
  if (!restaurant.stripe_customer_id || !restaurant.stripe_subscription_id) {
    return json({ error: 'No active Stripe subscription exists for this restaurant.' }, 400);
  }

  const meterEventName = config?.meter_event_name || 'chowseek_restaurant_impressions';
  await flushRestaurantUsage(admin, restaurant.id, meterEventName);

  const openInvoices = await stripe.invoices.list({
    customer: restaurant.stripe_customer_id,
    status: 'open',
    limit: 10,
  });
  const unpaidExisting = openInvoices.data.find((inv) => (inv.amount_remaining ?? 0) > 0);
  if (unpaidExisting) {
    return json(
      {
        error: `Pay your outstanding balance (${formatUsd(unpaidExisting.amount_remaining)}) before canceling.`,
        invoice_url: unpaidExisting.hosted_invoice_url ?? null,
        amount_due_cents: unpaidExisting.amount_remaining,
      },
      402,
    );
  }

  const canceledSubscription = await stripe.subscriptions.cancel(
    restaurant.stripe_subscription_id,
    { invoice_now: true, expand: ['latest_invoice'] },
  );

  let latestInvoice: Stripe.Invoice | null = null;
  if (canceledSubscription.latest_invoice) {
    latestInvoice = typeof canceledSubscription.latest_invoice === 'string'
      ? await stripe.invoices.retrieve(canceledSubscription.latest_invoice)
      : canceledSubscription.latest_invoice;
  }

  if (latestInvoice && latestInvoice.status === 'open' && (latestInvoice.amount_remaining ?? 0) > 0) {
    try {
      latestInvoice = await stripe.invoices.pay(latestInvoice.id);
    } catch {
      const refreshed = await stripe.invoices.retrieve(latestInvoice.id);
      await admin
        .from('restaurants')
        .update({
          active: false,
          subscription_status: 'past_due',
          updated_at: new Date().toISOString(),
        })
        .eq('id', restaurant.id);

      return json(
        {
          error: `Your placements are paused, but your final usage balance (${formatUsd(refreshed.amount_remaining)}) could not be charged automatically. Pay this invoice to settle your account.`,
          invoice_url: refreshed.hosted_invoice_url ?? null,
          amount_due_cents: refreshed.amount_remaining,
        },
        402,
      );
    }
  }

  const { error: updateError } = await admin
    .from('restaurants')
    .update({
      active: false,
      subscription_status: 'canceled',
      current_period_end: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', restaurant.id);
  if (updateError) throw updateError;

  return json({
    canceled: true,
    amount_paid_cents: latestInvoice?.amount_paid ?? 0,
  });
}

Deno.serve(
  withSupabase({ auth: 'user' }, async (req, context) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

    try {
      const body = await req.json();
      const restaurantId = String(body.restaurant_id ?? '');
      const action = String(body.action ?? 'portal');
      const admin = context.supabaseAdmin;
      await requireRestaurantOwner(admin, context.userClaims, restaurantId);

      const [{ data: restaurant, error: restaurantError }, { data: config, error: configError }] = await Promise.all([
        admin
          .from('restaurants')
          .select('id, stripe_customer_id, stripe_subscription_id, subscription_status, active')
          .eq('id', restaurantId)
          .single(),
        admin.rpc('restaurant_billing_get_config').single(),
      ]);
      if (restaurantError) throw restaurantError;
      if (configError) throw configError;

      if (action === 'cancel') {
        return await handleCancel(admin, restaurant, config);
      }

      if (!restaurant.stripe_customer_id) throw new Error('No Stripe customer exists for this restaurant yet.');

      const configurationId = await ensureRestaurantPortalConfiguration(
        admin,
        config?.stripe_portal_configuration_id ?? null,
      );
      const returnUrl = Deno.env.get('PORTAL_URL') ?? 'https://sponsor.chowseek.com/';
      const session = await stripe.billingPortal.sessions.create({
        customer: restaurant.stripe_customer_id,
        configuration: configurationId,
        return_url: returnUrl,
      });
      return json({ url: session.url });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }),
);
