-- Products can belong to one team member ("who is responsible for it"), and a member can be limited to
-- their own products: they then see only those products, and in orders only their own lines.
-- owner_id is the member's sign-in id (Supabase Auth user id, text like admin_permissions.user_id);
-- null = nobody in particular (every non-limited member sees it, as before).
alter table public.products add column if not exists owner_id text check (owner_id is null or length(owner_id) between 1 and 60);
create index if not exists products_owner_idx on public.products (owner_id) where owner_id is not null;

alter table public.admin_permissions add column if not exists own_products_only boolean not null default false;
-- An owner always sees everything.
alter table public.admin_permissions drop constraint if exists admin_permissions_owner_sees_all;
alter table public.admin_permissions add constraint admin_permissions_owner_sees_all check (not (role = 'owner' and own_products_only));
