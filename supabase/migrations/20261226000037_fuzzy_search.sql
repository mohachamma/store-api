-- Search that forgives typos ("jaket" → jacket) and spelling variants ("أحذية" / "احذيه", "écharpe" / "echarpe").
-- pg_trgm lives in the `extensions` schema (Supabase convention); functions are called schema-qualified.
create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

-- Lower case, no accents, Arabic letter variants folded, no diacritics / tatweel. Immutable so it can be indexed later.
create or replace function public.search_norm(t text) returns text
language sql immutable parallel safe
set search_path = ''
as $$
  select regexp_replace(
    translate(
      lower(coalesce(t, '')),
      'àáâãäåçèéêëìíîïñòóôõöùúûüýÿœæأإآٱةىؤئ',
      'aaaaaaceeeeiiiinooooouuuuyyoaااااهيوي'
    ),
    '[ًٌٍَُِّْـ]', '', 'g'
  )
$$;
