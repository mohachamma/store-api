-- Orders left pending are released after a number of HOURS (the owner chose 12), not days.
-- A card order that is already paid is never released by this job (the money must be refunded by hand first).
create function public.expire_pending_orders_after(p_hours integer) returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r record;
  n integer := 0;
begin
  if p_hours < 1 then
    raise exception 'p_hours must be >= 1' using errcode = '22023';
  end if;
  for r in
    select id from public.orders
     where status = 'pending' and payment_status <> 'paid'
       and created_at < now() - make_interval(hours => p_hours)
     for update skip locked
  loop
    perform public.cancel_order(r.id);
    n := n + 1;
  end loop;
  return n;
end
$$;

revoke all on function public.expire_pending_orders_after(integer) from public, anon, authenticated;
grant execute on function public.expire_pending_orders_after(integer) to service_role;

create index if not exists orders_pending_created_idx on public.orders (created_at) where status = 'pending';
