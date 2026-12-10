-- Ad tracking (Meta Pixel / TikTok Pixel + their server APIs).
-- ad_match: what the ad platforms need to recognise the buyer, kept only when the visitor accepted ad cookies,
--           and only until the purchase is sent (erased after 30 days at the latest by /cron/cleanup):
--           SHA-256 of the phone (never the number), the platforms' own cookies/click ids, IP and browser name.
-- ad_events: what was sent to each platform and when (shown on the order page; failed sends are retried by the cron).
alter table public.orders add column if not exists ad_match jsonb check (ad_match is null or jsonb_typeof(ad_match) = 'object');
alter table public.orders add column if not exists ad_events jsonb check (ad_events is null or jsonb_typeof(ad_events) = 'object');
create index if not exists orders_ad_match_idx on public.orders (created_at) where ad_match is not null;
