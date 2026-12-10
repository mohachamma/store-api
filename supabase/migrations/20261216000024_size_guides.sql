-- Size guides: a measurement table per kind of garment (tops, trousers, shoes, kids…), shown on the product page
-- and in "shop the look", with "how to measure" tips and a "find my size" helper (height/weight range per size).
-- A category can carry a guide (its sub-categories inherit it); a product can override it.
create table if not exists public.size_guides (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 60),         -- the owner's own label in the dashboard
  title       jsonb check (title is null or jsonb_typeof(title) = 'object'),
  intro       jsonb check (intro is null or jsonb_typeof(intro) = 'object'),
  unit        text not null default 'cm' check (unit in ('cm', 'in')),
  columns     jsonb not null default '[]'::jsonb check (jsonb_typeof(columns) = 'array'), -- [{key, label:{ar,fr,en}}]
  rows        jsonb not null default '[]'::jsonb check (jsonb_typeof(rows) = 'array'),    -- [{size, values[], heightMin…}]
  how_to      jsonb check (how_to is null or jsonb_typeof(how_to) = 'object'),
  fit_note    jsonb check (fit_note is null or jsonb_typeof(fit_note) = 'object'),
  image_path  text,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now()
);

alter table public.categories add column if not exists size_guide_id uuid references public.size_guides (id) on delete set null;
alter table public.products   add column if not exists size_guide_id uuid references public.size_guides (id) on delete set null;
create index if not exists categories_size_guide_idx on public.categories (size_guide_id);
create index if not exists products_size_guide_idx on public.products (size_guide_id);

alter table public.size_guides enable row level security;
create policy size_guides_admin_all on public.size_guides for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
create policy size_guides_public_read on public.size_guides for select to anon, authenticated using (true);
