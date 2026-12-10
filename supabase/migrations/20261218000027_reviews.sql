-- Verified reviews: only a customer holding a delivered order (its secret link) can review the pieces of that order.
-- The name shown is what the customer types for display (it is not linked to the order's contact details, which are
-- erased after confirmation anyway). Photos are stored on R2 like every other image.
create table public.reviews (
  id            uuid primary key default gen_random_uuid(),
  product_id    uuid not null references public.products (id) on delete cascade,
  order_id      uuid references public.orders (id) on delete set null,
  order_item_id uuid unique references public.order_items (id) on delete set null,
  rating        smallint not null check (rating between 1 and 5),
  body          text not null default '' check (char_length(body) <= 1500),
  author_name   text not null check (char_length(author_name) between 1 and 40),
  size          text not null default '',
  color         text not null default '',
  photos        text[] not null default '{}' check (cardinality(photos) <= 3),
  locale        text not null default 'ar' check (locale in ('ar', 'fr', 'en')),
  status        text not null default 'pending' check (status in ('pending', 'published', 'hidden')),
  reply         text check (reply is null or char_length(reply) <= 1000),
  replied_at    timestamptz,
  created_at    timestamptz not null default now(),
  published_at  timestamptz
);
create index reviews_product_published_idx on public.reviews (product_id, created_at desc) where status = 'published';
create index reviews_status_idx on public.reviews (status, created_at desc);
alter table public.reviews enable row level security;

-- enabled: show reviews and the form; autoPublish: publish without the owner's approval.
insert into public.site_settings (key, value) values ('reviews', '{"enabled": true, "autoPublish": false}'::jsonb)
on conflict (key) do nothing;
