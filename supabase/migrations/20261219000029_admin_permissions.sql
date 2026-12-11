-- Team permissions: what each dashboard member may open. A member without a row is an owner (every permission),
-- so the admins who existed before this table keep full access. The API writes a row when it invites someone.
create table public.admin_permissions (
  user_id     text primary key check (length(user_id) between 1 and 60),
  role        text not null check (role in ('owner', 'orders', 'catalog', 'marketing', 'custom')),
  permissions text[] not null default '{}' check (permissions <@ array['orders','customers','catalog','content','marketing','finance','delete','settings','team']::text[]),
  updated_at  timestamptz not null default now()
);
create trigger admin_permissions_updated before update on public.admin_permissions for each row execute function public.set_updated_at();
alter table public.admin_permissions enable row level security;
create policy admin_permissions_admin_all on public.admin_permissions for all to authenticated using (public.is_admin()) with check (public.is_admin());
