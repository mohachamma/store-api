-- Legal notice shown in the footer of every storefront page (edited in the dashboard: Content → announcement bar).
-- Starts with the owner's own wording; an existing value is never overwritten.
insert into public.site_settings (key, value) values (
  'disclaimer',
  jsonb_build_object(
    'ar', 'نحن متجر مستقل وغير تابع لأي شركة. جميع العلامات التجارية والشعارات المذكورة ملك لأصحابها.',
    'fr', 'Nous sommes une boutique indépendante, non affiliée à aucune marque. Toutes les marques et logos cités appartiennent à leurs propriétaires respectifs.',
    'en', 'We are an independent store, not affiliated with any brand. All trademarks and logos mentioned belong to their respective owners.'
  )
) on conflict (key) do nothing;
