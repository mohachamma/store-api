-- Category tree (Accueil > Homme > Vestes > Doudounes) and the kids department (Garçon / Fille).
-- One shared tree: a product picks its audience (department) and its category; a category shows in a
-- department only while it (or one of its sub-categories) has a published product for that department.

alter table public.categories
  add column parent_id uuid references public.categories (id) on delete restrict;
create index categories_parent_idx on public.categories (parent_id);
alter table public.categories add constraint categories_not_own_parent check (parent_id is null or parent_id <> id);

-- Kids: "boys" (Garçon), "girls" (Fille), "kids" (both). "unisex" stays adult women + men.
alter table public.products drop constraint if exists products_audience_check;
alter table public.products
  add constraint products_audience_check check (audience in ('women', 'men', 'unisex', 'boys', 'girls', 'kids'));

-- Kids page content (editable), same shape as the Women's / Men's pages.
insert into public.site_settings (key, value) values
  ('kids_page', '{
    "enabled": true,
    "title": {"ar": "أطفال", "fr": "Enfant", "en": "Kids"},
    "subtitle": {"ar": "ملابس الأولاد والبنات", "fr": "Garçon et fille", "en": "Boys and girls"},
    "hero_path": null
  }'::jsonb)
on conflict (key) do nothing;

drop policy site_settings_public_read on public.site_settings;
create policy site_settings_public_read on public.site_settings for select to anon, authenticated
  using (key in ('announcement', 'store_info', 'brands_strip', 'sale_page', 'why_us', 'newsletter', 'draft_notice', 'women_page', 'men_page', 'kids_page'));
