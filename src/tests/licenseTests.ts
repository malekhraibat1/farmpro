import {
  evaluateLicense,
  evaluateOffline,
  evaluateAccountIsolation,
  normalizeServerLicense,
  ServerLicense,
} from '../services/licenseService';

/** اختبارات ترخيص/اشتراك متعدد الصيدليات وعزل الحسابات. */
export function runLicenseTests(): { passed: number; failed: number; results: string[] } {
  let passed = 0;
  let failed = 0;
  const results: string[] = ['\n[LICENSE] اشتراك خادمي وعزل صيدليات:'];
  const assert = (cond: boolean, label: string) => {
    if (cond) { passed++; results.push(`  ✅ ${label}`); }
    else { failed++; results.push(`  ❌ ${label}`); }
  };
  const now = new Date('2026-12-30T10:00:00Z').getTime();
  const base: ServerLicense = {
    ownerId: 'owner-1', plan: 'annual', status: 'active', isActive: true,
    startsAt: '2026-01-01T00:00:00Z', expiresAt: '2027-06-01T00:00:00Z',
    maxDevices: 3, maxUsers: 5, graceDays: 14,
  };

  assert(evaluateLicense(null, { now }).state === 'local', 'بلا ترخيص خادمي: محلي ولا قفل مفاجئ');
  assert(evaluateLicense(base, { now }).state === 'active', 'اشتراك فعال بعيد الانتهاء');
  assert(
    evaluateLicense({ ...base, status: 'trial', plan: 'trial', expiresAt: '2027-03-01T00:00:00Z' }, { now }).state === 'trial',
    'فترة تجريبية'
  );
  assert(
    evaluateLicense({ ...base, expiresAt: '2027-01-05T00:00:00Z' }, { now }).state === 'expiring_soon',
    'قرب الانتهاء ينبّه قبل القفل'
  );
  const grace = evaluateLicense({ ...base, expiresAt: '2026-12-25T00:00:00Z' }, { now });
  assert(grace.state === 'grace' && grace.canWork, 'داخل فترة السماح: العمل مستمر');
  const expired = evaluateLicense({ ...base, expiresAt: '2026-11-01T00:00:00Z' }, { now });
  assert(expired.state === 'expired' && !expired.canWork, 'بعد السماح: منتهي');
  assert(
    evaluateLicense({ ...base, status: 'suspended', isActive: false }, { now }).state === 'suspended',
    'موقوف من الخادم'
  );
  assert(
    evaluateLicense({ ...base, deviceCount: 4 }, { now, thisDeviceRegistered: false }).state === 'device_limit',
    'تجاوز حد الأجهزة لجهاز جديد'
  );
  assert(
    evaluateLicense({ ...base, deviceCount: 4 }, { now, thisDeviceRegistered: true }).state === 'active',
    'جهاز مسجل أصلاً لا يُقفل بتجاوز لاحق'
  );
  assert(
    evaluateLicense({ ...base, userCount: 9 }, { now }).state === 'user_limit',
    'تجاوز حد المستخدمين ينبّه'
  );

  const offline = evaluateOffline({ license: base, verifiedAt: now - 5 * 86400000 }, now);
  assert(offline.state === 'offline_grace' && offline.canWork, 'دون إنترنت بعد تحقق حديث: عمل مستمر');
  const offlineOld = evaluateOffline({ license: base, verifiedAt: now - 40 * 86400000 }, now);
  assert(!offlineOld.canWork, 'دون تحقق أكثر من 30 يوماً: يطلب اتصالاً');

  const normalized = normalizeServerLicense({
    owner_id: 'o1', plan: 'annual', is_active: true,
    expires_at: '2027-01-01T00:00:00Z', max_devices: 0, max_users: 'x', grace_days: -3,
  });
  assert(!!normalized && normalized.maxDevices === 3 && normalized.maxUsers === 5 && normalized.graceDays === 14,
    'قيم حدود فاسدة تعود لافتراضيات آمنة');
  assert(normalizeServerLicense({}) === null, 'صف بلا مالك مرفوض');
  assert(normalizeServerLicense({ owner_id: 'o1', is_active: false })?.status === 'suspended',
    'is_active=false يعني موقوف');

  assert(evaluateAccountIsolation({ currentOwnerId: 'a' }).decision === 'first_bind', 'أول ربط حساب');
  assert(evaluateAccountIsolation({ boundOwnerId: 'a', currentOwnerId: 'a' }).decision === 'ok', 'حساب مطابق');
  assert(evaluateAccountIsolation({ boundOwnerId: 'a', currentOwnerId: 'b' }).decision === 'blocked',
    'حساب مختلف: منع اختلاط صيدليتين');
  assert(
    evaluateAccountIsolation({ boundOwnerId: 'a', currentOwnerId: 'a', boundProjectRef: 'p1', currentProjectRef: 'p2' }).decision === 'blocked',
    'مشروع مختلف: منع الرفع'
  );
  assert(evaluateAccountIsolation({}).decision === 'blocked', 'بلا تسجيل دخول: منع');

  return { passed, failed, results };
}
