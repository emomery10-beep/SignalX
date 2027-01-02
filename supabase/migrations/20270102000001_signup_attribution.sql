-- Which campaign / creator link brought each signup. One row per user, written once
-- at signup from the first-party `ab_attr` cookie (see lib/signup-attribution.ts).
-- Only explicit campaign params are stored (utm_source/medium/campaign, ref) — no
-- referrer or fingerprint data. Service-role only: RLS on, no policies, no grants.
create table if not exists signup_attribution (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  source       text,
  medium       text,
  campaign     text,
  ref          text,
  landing_path text,
  created_at   timestamptz not null default now()
);

create index if not exists signup_attribution_source_idx on signup_attribution (source, campaign);

alter table signup_attribution enable row level security;
revoke all on signup_attribution from anon, authenticated;
