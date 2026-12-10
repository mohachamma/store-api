-- Color versions of a look: extra photos of the same model wearing the same pieces in other colors
-- (for example the jacket in black instead of blue). The storefront swaps the photo when the customer
-- picks another color. `colors` maps a product id to the color key worn in that photo.
create table if not exists public.look_versions (
  id          uuid primary key default gen_random_uuid(),
  look_id     uuid not null references public.looks (id) on delete cascade,
  image_path  text not null,
  colors      jsonb not null default '{}'::jsonb check (jsonb_typeof(colors) = 'object'),
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists look_versions_look_idx on public.look_versions (look_id, sort_order);

alter table public.look_versions enable row level security;
create policy look_versions_admin_all on public.look_versions for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
create policy look_versions_public_read on public.look_versions for select to anon, authenticated
  using (exists (select 1 from public.looks l where l.id = look_id and l.is_published));
