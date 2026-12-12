-- One order per checkout attempt: the storefront sends an Idempotency-Key with POST /orders, so a double tap or a retry
-- on a weak connection returns the same order instead of creating a second one. Not personal data.
alter table public.orders add column if not exists idempotency_key text;
-- The card payment page of the order, so a repeated request can send the customer back to the same page.
alter table public.orders add column if not exists checkout_url text;
create unique index if not exists orders_idempotency_key_key on public.orders (idempotency_key) where idempotency_key is not null;
