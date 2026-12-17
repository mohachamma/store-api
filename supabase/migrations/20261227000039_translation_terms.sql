-- Translations the owner taught the dashboard: an Arabic name and its French / English
-- ("سروال بالازو" → "Pantalons palazzo" / "Palazzo trousers"). Saved when a name the built-in
-- clothing dictionary did not know is saved with a French or English text typed by hand.
-- Store vocabulary only, no customer data. Server access only.
create table public.translation_terms (
  id          uuid primary key default gen_random_uuid(),
  ar          text not null check (length(ar) between 1 and 80),
  -- Folded Arabic (no tashkeel, one alef / ta marbuta / ya, no "ال"): one row per spelling family.
  ar_key      text not null unique check (length(ar_key) between 1 and 80),
  fr          text not null default '' check (length(fr) <= 80),
  en          text not null default '' check (length(en) <= 80),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (fr <> '' or en <> '')
);
alter table public.translation_terms enable row level security;
revoke all on public.translation_terms from anon, authenticated;
