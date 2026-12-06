-- Sales made in the physical shop (not through the website): the owner records them from the dashboard.
-- Each row takes the pieces out of stock and counts in the profit report. Names, color and size are
-- snapshots so the history stays readable even if the product is later renamed or deleted.
create table public.store_sales (
  id           uuid primary key default gen_random_uuid(),
  variant_id   uuid references public.product_variants (id) on delete set null,
  product_id   uuid references public.products (id) on delete set null,
  product_name jsonb not null,                                    -- {ar, fr, en} at the time of sale
  color        text not null default '',
  size         text not null default '',
  quantity     integer not null check (quantity between 1 and 1000),
  unit_price   integer not null check (unit_price >= 0),          -- what the customer paid for one piece (DZD)
  unit_cost    integer check (unit_cost is null or unit_cost >= 0), -- what one piece cost us, copied from the variant
  total        integer not null check (total >= 0),
  sold_at      timestamptz not null default now(),
  note         text check (note is null or length(note) <= 200),
  created_at   timestamptz not null default now(),
  constraint store_sales_total check (total = quantity * unit_price)
);
create index store_sales_sold_at_idx on public.store_sales (sold_at desc);
create index store_sales_product_idx on public.store_sales (product_id);

alter table public.store_sales enable row level security;   -- no policies: only the API (service key) can read or write
