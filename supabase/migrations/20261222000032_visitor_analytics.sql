-- Visitor statistics for the dashboard, without cookies and without personal data.
--
-- analytics_counts: one counter per day (Algeria time) × metric × key, e.g. (2026-12-13, 'page', '/sale') = 57.
--   metrics: views (page views), visitors (different visitors that day), page (views per path), product (product page
--   views per product id), source / device / locale (per visitor, counted on their first visit of the day),
--   step (visitors who reached: product, cart, checkout), search (searches per query).
--   Small: the number of rows grows with days × pages, not with visits. Kept until the owner deletes them.
-- analytics_visitors: today's one-way visitor codes (HMAC of the day + IP + browser, keyed with a server secret,
--   so a code cannot be turned back into an address and changes every day). Only used to count a visitor once
--   per day and to know which steps they already reached; deleted by /cron/cleanup after two days.
create table public.analytics_counts (
  day     date not null,
  metric  text not null check (metric in ('views', 'visitors', 'page', 'product', 'source', 'device', 'locale', 'step', 'search')),
  key     text not null default '' check (length(key) <= 200),
  n       integer not null default 0,
  primary key (day, metric, key)
);
create index analytics_counts_metric_idx on public.analytics_counts (metric, day);

create table public.analytics_visitors (
  day      date not null,
  visitor  text not null check (length(visitor) = 32),
  steps    smallint not null default 0,      -- bits: 1 visit, 2 product page, 4 added to cart, 8 checkout
  events   integer not null default 0,       -- events today (a runaway script stops being counted)
  primary key (day, visitor)
);

alter table public.analytics_counts enable row level security;    -- no policies: only the API (service key) reads or writes
alter table public.analytics_visitors enable row level security;

-- New dashboard permission "analytics" (the Visitors screen). Owners (no row) get it automatically;
-- members with the ready-made "marketing" role get it too, like the API's preset.
alter table public.admin_permissions drop constraint if exists admin_permissions_permissions_check;
alter table public.admin_permissions add constraint admin_permissions_permissions_check
  check (permissions <@ array['orders','customers','catalog','content','marketing','analytics','finance','delete','settings','team']::text[]);
update public.admin_permissions set permissions = array_append(permissions, 'analytics')
 where role = 'marketing' and not ('analytics' = any(permissions));

-- Privacy policy: one paragraph about the visit statistics (added once, at the end of each language).
update public.pages set body = jsonb_set(body, '{ar}', to_jsonb((body->>'ar') || E'\n\n' ||
  '- **إحصاءات الزيارات:** نعدّ الزيارات (الصفحات المفتوحة، المنتجات المشاهدة، الإضافة إلى السلة، مصدر الزيارة، نوع الجهاز، اللغة، كلمات البحث) لنحسّن المتجر. لا نستعمل لذلك كوكيز ولا نحفظ عنوان IP ولا أي معلومة تعرّف بك: نحسب منه رمزاً مؤقتاً لا يمكن الرجوع منه إلى العنوان، يتغيّر كل يوم ويُحذف بعد يومين.'))
where slug = 'privacy' and coalesce(body->>'ar', '') <> '' and position('إحصاءات الزيارات' in body->>'ar') = 0;

update public.pages set body = jsonb_set(body, '{fr}', to_jsonb((body->>'fr') || E'\n\n' ||
  '- **Statistiques de visite :** nous comptons les visites (pages ouvertes, articles consultés, ajouts au panier, provenance, type d''appareil, langue, recherches) pour améliorer la boutique. Sans cookie, sans conserver votre adresse IP ni aucune donnée qui vous identifie : nous en tirons un code temporaire irréversible, qui change chaque jour et est effacé au bout de deux jours.'))
where slug = 'privacy' and coalesce(body->>'fr', '') <> '' and position('Statistiques de visite' in body->>'fr') = 0;

update public.pages set body = jsonb_set(body, '{en}', to_jsonb((body->>'en') || E'\n\n' ||
  '- **Visit statistics:** we count visits (pages opened, items viewed, add to cart, where the visit came from, device type, language, searches) to improve the shop. No cookies, and we never keep your IP address or anything that identifies you: we derive a temporary one-way code from it that changes every day and is deleted after two days.'))
where slug = 'privacy' and coalesce(body->>'en', '') <> '' and position('Visit statistics' in body->>'en') = 0;
