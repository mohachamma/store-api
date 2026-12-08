-- Looks become "shop the look" bundles:
--  * a name (ar/fr/en) shown on the look sheet;
--  * an optional bundle discount in percent: when the cart holds every (published) piece of the look,
--    the server takes that percent off those pieces; with one piece missing, normal prices apply;
--  * the color of each piece as worn in the photo (pre-selected in the sheet).
-- Orders keep a snapshot of the bundle discounts they received (look_discount is also included in discount_total).
alter table public.looks add column if not exists name jsonb check (name is null or jsonb_typeof(name) = 'object');
alter table public.looks add column if not exists discount_percent smallint check (discount_percent is null or discount_percent between 1 and 90);
alter table public.look_products add column if not exists color text check (color is null or length(color) <= 40);

alter table public.orders add column if not exists look_discount integer not null default 0 check (look_discount >= 0);
alter table public.orders add column if not exists look_bundles jsonb check (look_bundles is null or jsonb_typeof(look_bundles) = 'array');
