-- Security: close Supabase's automatic REST/GraphQL access (PostgREST, "Data API") to every table in public.
--
-- The storefront and the dashboard never talk to the database: only this API does, with its own connection
-- (the postgres role, which owns the tables). The policies written in phase 2 for direct client access were
-- never used, but they stayed reachable with the project's public key:
--   * any dashboard team member (role "admin" in the sign-in) could read and change every table directly,
--     including admin_permissions, bypassing the team permissions;
--   * anyone could read variant cost prices; a customer could read and change the owner's private note.
-- From now on the anon and authenticated roles have no privilege at all, and no policy is left.
-- RLS stays enabled on every table, so a table without privileges or policies is closed twice.

-- 1) Drop every policy in public (all were for direct client access).
do $$
declare p record;
begin
  for p in select schemaname, tablename, policyname from pg_policies where schemaname = 'public' loop
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
  end loop;
end $$;

-- 2) Take every privilege away from the client roles, on what exists now…
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated;

-- 3) …and on what later migrations create (objects created by the role running the migrations).
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;

-- 4) Safety net: RLS on every table in public (it already is; this catches any table missed in the past).
do $$
declare t record;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity loop
    execute format('alter table public.%I enable row level security', t.relname);
  end loop;
end $$;
