-- Looks ("outfit" photos on the home page and collection pages) become editable from the dashboard.
-- created_at gives a stable tie-break for reordering, like the other ordered tables.
alter table public.looks add column if not exists created_at timestamptz not null default now();
