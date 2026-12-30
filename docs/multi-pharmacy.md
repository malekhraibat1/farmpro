# بيع فارما برو لأكثر من صيدلية

## النموذج
- كل صيدلية: نسخة محلية معزولة (مدير النسخ) + حساب Supabase خاص بها،
  أو مشروع واحد بعضويات معزولة بسياسات RLS (`pharmacy_members`).
  النموذج الأبسط والأقوى عزلاً للبيع: مشروع/حساب خاص لكل صيدلية.
- النسخة المربوطة بحساب/مشروع لا تُرفع لحساب أو مشروع آخر؛ البرنامج
  يمنع ذلك ويطلب نسخة جديدة، حتى لا تختلط بيانات صيدليتين.
- الاشتراك خادمي: جدول `licenses` قراءة فقط للعميل. التفعيل والتجديد
  والإيقاف من لوحة Supabase أو `service_role` فقط، ولا أسرار ترخيص
  في جهاز الصيدلية.
- الحالات: `trial` تجريبي، `active` فعال، `expired` منتهٍ،
  `suspended` موقوف. بعد الانتهاء فترة سماح (`grace_days`، افتراضي 14)
  يعمل فيها البرنامج مع تنبيه، ودون إنترنت يعتمد آخر تحقق ناجح حتى
  30 يوماً.
- حدود الخطة: `max_devices` (افتراضي 3، يُفرض خادمياً بمشغّل على
  `license_devices`) و`max_users` (افتراضي 5، تنبيه عند التجاوز).

## إصدار اشتراك لصيدلية جديدة (يدوي، من لوحة Supabase)
1. أنشئ مشروع Supabase للصيدلية وشغّل سكربت المخطط الآمن من داخل
   البرنامج (الربط السحابي) — آمن لإعادة التشغيل.
2. أنشئ حساب مالك الصيدلية في Supabase Auth، وانسخ `user_id`.
3. أدخل صف الترخيص (استبدل القيم):

```sql
INSERT INTO licenses (owner_id, plan, status, is_active, starts_at, expires_at,
                      max_devices, max_users, grace_days, notes)
VALUES ('<owner-user-id>', 'annual', 'active', TRUE, now(),
        now() + interval '1 year', 3, 5, 14, 'اسم الصيدلية')
ON CONFLICT (owner_id) DO UPDATE SET
  plan = EXCLUDED.plan, status = EXCLUDED.status, is_active = EXCLUDED.is_active,
  expires_at = EXCLUDED.expires_at, max_devices = EXCLUDED.max_devices,
  max_users = EXCLUDED.max_users, grace_days = EXCLUDED.grace_days,
  updated_at = now();
INSERT INTO pharmacy_members (owner_id, user_id, role)
VALUES ('<owner-user-id>', '<owner-user-id>', 'admin')
ON CONFLICT (owner_id, user_id) DO NOTHING;
```

4. للتجربة: `plan='trial', status='trial', expires_at=now()+interval '30 days'`.
5. للإيقاف: `UPDATE licenses SET status='suspended', is_active=FALSE WHERE owner_id='<...>';`
6. في جهاز الصيدلية: أنشئ نسخة جديدة، اربط حسابها، سجّل الدخول،
   تحقق من «الإعدادات ← اشتراك الصيدلية والترخيص»، وخذ نسخة
   احتياطية مشفرة أولى.

## التسعير
لا أسعار مضمّنة في الكود. اقتراح نموذج: اشتراك سنوي لكل صيدلية
يشمل عدد أجهزة/مستخدمين محدداً + إعداد وتدريب ودعم، وترقية خطة عند
تجاوز الحدود. حدّد السعر حسب السوق قبل البيع.

## حدود صريحة
- عميل معدّل بالكامل على جهاز الصيدلية لا يمكن منعه مطلقاً من العمل
  دون إنترنت؛ الحماية العملية هي الخادم: بلا اشتراك فعال لا مزامنة
  ولا أجهزة جديدة، وبيانات السحابة معزولة بـRLS.
- لا تستخدم مفتاح `service_role` في البرنامج أو روابط المشاركة أبداً؛
  العميل يستخدم `anon` فقط والبرنامج يرفض غيره.
