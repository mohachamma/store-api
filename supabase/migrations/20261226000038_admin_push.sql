-- Phones / computers of team members that asked for new-order notifications (Web Push).
-- Holds only the push service address and its encryption keys; no customer data. Server access only.
create table public.admin_push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  user_id     text not null check (length(user_id) between 1 and 60),
  endpoint    text not null unique check (endpoint ~ '^https://' and length(endpoint) <= 1000),
  p256dh      text not null check (length(p256dh) between 20 and 200),
  auth        text not null check (length(auth) between 8 and 100),
  locale      text not null default 'ar' check (locale in ('ar', 'fr')),
  created_at  timestamptz not null default now(),
  last_ok_at  timestamptz
);
create index admin_push_subscriptions_user_idx on public.admin_push_subscriptions (user_id, created_at);
alter table public.admin_push_subscriptions enable row level security;
revoke all on public.admin_push_subscriptions from anon, authenticated;
