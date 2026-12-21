-- Record explicit in-portal acceptance of recurring $20 CPM sponsorship terms
-- before redirecting to Stripe Checkout (required when Stripe Managed Payments
-- is enabled, since Managed Payments does not allow custom_text on Checkout).

create table if not exists public.restaurant_sponsorship_terms_consents (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  terms_version text not null check (length(btrim(terms_version)) between 1 and 80),
  terms_text text not null check (length(btrim(terms_text)) between 1 and 1000),
  stripe_checkout_session_id text,
  accepted_at timestamptz not null default now()
);

create index if not exists restaurant_sponsorship_terms_consents_restaurant_idx
  on public.restaurant_sponsorship_terms_consents (restaurant_id, terms_version, accepted_at desc);

create index if not exists restaurant_sponsorship_terms_consents_user_idx
  on public.restaurant_sponsorship_terms_consents (user_id, accepted_at desc);

alter table public.restaurant_sponsorship_terms_consents enable row level security;

revoke all on public.restaurant_sponsorship_terms_consents from public, anon, authenticated;
grant select, insert on public.restaurant_sponsorship_terms_consents to service_role;
