-- "Tell me when it is back": a visitor leaves his phone number for a sold-out size (one variant).
-- The number is personal data, so it is kept only while waiting: when the owner sends the WhatsApp message
-- (or deletes the request) the number is erased and only the fact that someone asked stays (demand counts).
-- Requests still waiting after 90 days are deleted by /cron/cleanup.
create table public.stock_alerts (
  id          uuid primary key default gen_random_uuid(),
  variant_id  uuid not null references public.product_variants (id) on delete cascade,
  phone       text check (phone is null or phone ~ '^0[2-7][0-9]{7,8}$'),
  locale      text not null default 'ar' check (locale in ('ar', 'fr', 'en')),
  created_at  timestamptz not null default now(),
  notified_at timestamptz,
  constraint stock_alerts_phone_until_notified check ((notified_at is null) = (phone is not null))
);
create unique index stock_alerts_waiting_uniq on public.stock_alerts (variant_id, phone) where notified_at is null;
create index stock_alerts_variant_idx on public.stock_alerts (variant_id, created_at);
create index stock_alerts_phone_idx on public.stock_alerts (phone) where phone is not null;

alter table public.stock_alerts enable row level security;   -- no policies: only the API (service key) can read or write
