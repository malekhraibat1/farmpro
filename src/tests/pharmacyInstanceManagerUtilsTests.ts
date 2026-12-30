/**
 * Unit tests for the helpers extracted from
 * PharmacyInstanceManagerModal.tsx into
 * src/components/pharmacyInstanceManagerUtils.ts.
 * Kept in a separate file (wired in runTests.ts) so this PR does not
 * touch src/tests/unitTests.ts, which several other open PRs modify.
 */
import {
  buildInstanceShareText,
  instanceBackupFileName,
} from '../components/pharmacyInstanceManagerUtils';

export function runPharmacyInstanceManagerUtilsTests(): {
  passed: number;
  failed: number;
  results: string[];
} {
  let passed = 0;
  let failed = 0;
  const results: string[] = ['\n[InstanceManagerUtils] نص المشاركة واسم ملف النسخة الاحتياطية:'];

  function assert(condition: boolean, testName: string) {
    if (condition) {
      passed++;
      results.push(`  ✓ [PASS] ${testName}`);
    } else {
      failed++;
      results.push(`  ✗ [FAIL] ${testName}`);
    }
  }

  // Local instance, no username -> defaults to admin, exact text.
  const localText = buildInstanceShareText(
    { pharmacyName: 'صيدلية النور', code: 'NOOR-01' },
    'https://example.test/?instance=noor',
  );
  assert(
    localText ===
      '🏢 بيانات الدخول والتشغيل لصيدلية: صيدلية النور\n' +
        '🔗 الرابط المباشر:\nhttps://example.test/?instance=noor\n\n' +
        '👤 اسم المستخدم: admin\n' +
        '🔑 كلمة المرور: (يُرسلها لك المدير بشكل منفصل)\n' +
        '🛡️ كود النسخة: NOOR-01\n💻 وضع التشغيل: محلي معزول',
    'نص مشاركة نسخة محلية حرفياً مع اسم مستخدم افتراضي admin',
  );
  assert(!localText.includes('السيرفر السحابي'), 'النسخة المحلية بلا سطر سحابي');

  // Cloud instance with its own username.
  const cloudText = buildInstanceShareText(
    {
      pharmacyName: 'صيدلية الشفاء',
      username: 'dr_ahmad',
      code: 'SHIFA-02',
      supabaseConfig: { url: 'https://xyz.supabase.co', anonKey: 'anon' },
    },
    'https://example.test/?instance=shifa',
  );
  assert(cloudText.includes('👤 اسم المستخدم: dr_ahmad'), 'اسم المستخدم الخاص يظهر كما هو');
  assert(
    cloudText.includes('☁️ السيرفر السحابي الخاص: متصل ومستقل (https://xyz.supabase.co)'),
    'سطر السيرفر السحابي مع رابط النسخة',
  );
  assert(!cloudText.includes('وضع التشغيل: محلي'), 'النسخة السحابية بلا سطر محلي');
  assert(
    !cloudText.includes('anon'),
    'مفتاح anon لا يتسرب إلى نص المشاركة',
  );

  assert(
    instanceBackupFileName({ pharmacyName: 'صيدلية النور', code: 'NOOR-01' }) ===
      'نسخة_صيدلية_صيدلية النور_NOOR-01.json',
    'اسم ملف النسخة الاحتياطية كما كان قبل الاستخراج',
  );

  return { passed, failed, results };
}
