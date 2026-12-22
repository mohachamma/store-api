# نقل الـ API إلى Cloudflare Workers

نفس الكود يشتغل في مكانين:
- **Vercel** عبر `src/index.ts`، كما كان من قبل.
- **Cloudflare Workers** عبر `src/worker.ts` و`wrangler.jsonc`.

لهذا نجرّب Cloudflare وVercel ما زال يشتغل، ثم نحوّل المتجر واللوحة إليه.

## ما الذي يختلف على Cloudflare (تقني)

- **قاعدة البيانات:** كل طلب يفتح اتصالاً واحداً به ويغلقه في النهاية، لأن Cloudflare لا يسمح أن يستعمل طلبٌ اتصالَ طلب آخر (`src/lib/request-scope.ts` و`scopedDb()` في `src/lib/db.ts`).
- **Hyperdrive (اختياري):** إذا أضفناه بالاسم `HYPERDRIVE`، يُستعمل بدل `DATABASE_URL` ليبقي الاتصالات جاهزة قرب قاعدة البيانات.
- **الأعمال بعد الرد:** تحديث المتجر وإرسال Sentry تمر عبر `ctx.waitUntil` (الدالة `runLater`).
- **المهمة الليلية:** أصبحت Cron Trigger في `wrangler.jsonc` (03:00 UTC)، وتستدعي نفس `/cron/cleanup` بنفس `CRON_SECRET`.
  - في كل تشغيل تراجع 30 طرداً و8 أحداث إعلانية فقط، لأن الخطة المجانية تسمح بـ 50 اتصالاً خارجياً لكل تشغيل.
- **Sentry:** يبدأ مع أول طلب، لأن Cloudflare يمنع تشغيله عند تحميل الكود.
- **`/openapi.json`:** يُبنى مرة واحدة فقط، لأن بناءه يأخذ حوالي 100 ms من المعالج.

## قياسات محلية

جرّبنا النسخة محلياً على محرك Cloudflare (`wrangler dev`) مع Postgres حقيقي، ونجح كل ما يلي:
- الصفحات.
- الطلب، ولا يتكرر عند الإرسال مرتين.
- المهمة الليلية.
- 30 طلباً في نفس الوقت.
- لوحة التحكم.
- إشعارات الهاتف.
- Sentry.

وقت المعالج لكل طلب (من النسخة المحلية، بعد التسخين):
- **أغلب الطلبات:** من 1 إلى 5 ms.
- **الصفحة الرئيسية `/catalog/home`:** حوالي 8 ms.
- **بعض الطلبات تقفز** أحياناً إلى 10–28 ms.

حد الخطة المجانية **10 ms لكل طلب**. لذلك:
- يمكن البدء بالخطة المجانية.
- إذا ظهرت أخطاء **"Exceeded CPU"** في Cloudflare → Workers → `store-api` → Logs، الحل هو **Workers Paid بـ 5 دولارات في الشهر**، بدون أي تغيير في الكود.

## خطوات صاحب المتجر

### 1) ربط المستودع (مرة واحدة)

1. في Cloudflare افتح **Workers & Pages** ← **Create** ← **Import a repository** ← GitHub ← اختر `store-api`.
2. **Production branch:** `main`.
3. **Build command:** `npm run db:migrate`. هذا يشغّل migrations قاعدة البيانات قبل كل نشر، كما كان يحدث في Vercel.
4. **Deploy command:** `npx wrangler deploy`.
5. أطفئ **Builds for non-production branches**، حتى لا تُبنى فروع Dependabot.

### 2) المتغيرات والأسرار

1. افتح **Worker `store-api`** ← **Settings** ← **Variables and Secrets**.
2. أضف كل متغير كـ **Secret**، بنفس الأسماء الموجودة في Vercel:

   ```
   WEB_ORIGIN, ADMIN_ORIGIN, PUBLIC_API_URL,
   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
   DATABASE_URL,
   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL,
   ZR_EXPRESS_API_KEY, ZR_EXPRESS_TENANT_ID,
   CRON_SECRET, FINGERPRINT_SECRET, STOREFRONT_SECRET,
   SENTRY_DSN
   ```

3. أضف `MIGRATIONS_DATABASE_URL` أيضاً في **Settings** ← **Build** ← **Variables and secrets**، لأن migrations تعمل وقت البناء.

**ملاحظات:**
- Vercel لا يُظهر قيم الأسرار المحفوظة كـ Sensitive. انسخها من مصدرها:
  - Supabase: **Project Settings**.
  - R2: **Cloudflare** ← **R2** ← **API tokens**.
  - ZR Express: البوابة.
- **`FINGERPRINT_SECRET`** يجب أن يبقى **نفس القيمة القديمة** إن كانت محفوظة عندك. إذا ضاعت وأنشأت قيمة جديدة:
  - طلبات الزبائن القديمة **المؤكدة** لن يُعثر عليها من صفحة «تتبع طلبي».
  - سجلّ الزبائن المتكررين يبدأ من جديد.
  - على كل عضو أن يفعّل إشعارات الهاتف مرة أخرى.
  - لا يضيع أي طلب ولا أي مبلغ.
- **`CRON_SECRET` و`STOREFRONT_SECRET`** يمكن أن تكون قيماً جديدة. لكن `STOREFRONT_SECRET` يجب أن يكون **نفس القيمة** في `store-web`.
- **`PUBLIC_API_URL`** يصبح العنوان الجديد، مثلاً `https://store-api.<حسابك>.workers.dev`.

### 3) الاختبار

افتح `https://store-api.<حسابك>.workers.dev/health?strict=1`. يجب أن ترى `"databaseConnection":"ok"`.

### 4) التحويل

1. في `store-web` و`store-admin` غيّر `NEXT_PUBLIC_API_URL` إلى العنوان الجديد، ثم أعد النشر.
2. نغيّر مراقبة Sentry (uptime) إلى العنوان الجديد.
3. بعد أسبوع بدون مشاكل نوقف مشروع `store-api` في Vercel.

### 5) Hyperdrive (اختياري، مجاني حتى 100,000 استعلام في اليوم)

1. افتح **Storage & Databases** ← **Hyperdrive** ← **Create**.
2. أدخل رابط اتصال Supabase المباشر (Direct connection). تجده في Supabase ← **Connect**.
3. أعطني **ID** الإعداد فقط، وليس الرابط، وأنا أضيفه في `wrangler.jsonc`.
