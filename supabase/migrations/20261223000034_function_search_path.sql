-- Security (Supabase advisor "function_search_path_mutable"): pin the search_path of every function in public,
-- so a function never resolves a table or function name through a schema chosen by the caller.
-- `public, pg_temp` keeps today's behaviour (the functions use public objects) with pg_temp last.
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f'
       and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
  loop
    execute format('alter function %s set search_path = public, pg_temp', f.sig);
  end loop;
end $$;
