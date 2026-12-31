-- Real infrastructure invoices (Vercel, Supabase, ...) entered by an admin so the
-- admin Costs tab can show actual platform spend next to AI API spend (api_usage).
-- One row per (month, provider). Service-role only: RLS on, no policies, no grants.
create table if not exists platform_invoices (
  id          uuid primary key default gen_random_uuid(),
  month       text not null check (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  provider    text not null check (provider in ('vercel','supabase','other')),
  amount_usd  numeric(12,2) not null check (amount_usd >= 0),
  note        text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (month, provider)
);

alter table platform_invoices enable row level security;
revoke all on platform_invoices from anon, authenticated;
