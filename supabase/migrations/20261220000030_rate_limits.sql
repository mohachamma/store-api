-- Request counters for abuse protection (sign-in, sign-up, password reset, newsletter, back-in-stock requests).
-- One row per bucket (e.g. "login:email:<hash>"); identifiers are one-way hashes, never a plain email or IP.
-- Rows whose window ended more than a day ago are deleted by /cron/cleanup.
create table public.rate_limits (
  bucket    text primary key,
  hits      integer not null default 1,
  reset_at  timestamptz not null
);
create index rate_limits_reset_idx on public.rate_limits (reset_at);

alter table public.rate_limits enable row level security;   -- no policies: only the API (service key) can read or write
