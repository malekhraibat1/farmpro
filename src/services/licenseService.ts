/**
 * منطق ترخيص/اشتراك فارما برو للبيع لأكثر من صيدلية.
 *
 * المبدأ: الخادم (Supabase: جدول licenses، قراءة فقط للعميل) هو المرجع
 * عند توفره، والترخيص المحلي القديم يبقى مرجع النسخ غير المربوطة حتى
 * لا تُقفل صيدلية قائمة فجأة. لا أسرار ترخيص في العميل: الحالة تُقرأ
 * من الخادم، والتفعيل/التجديد من لوحة Supabase أو service_role فقط.
 * فترة سماح بعد الانتهاء وفترة عمل دون إنترنت بعد آخر تحقق ناجح، حتى
 * لا يتوقف البيع بسبب انقطاع اتصال.
 */

export type LicenseStatus = 'trial' | 'active' | 'expired' | 'suspended';

export interface ServerLicense {
  ownerId: string;
  plan: string;
  status: LicenseStatus;
  isActive: boolean;
  startsAt: string | null;
  expiresAt: string | null;
  maxDevices: number;
  maxUsers: number;
  graceDays: number;
  deviceCount?: number;
  userCount?: number;
}

export type LicenseState =
  | 'local' // لا ترخيص خادمي بعد: الترخيص المحلي هو المرجع (نسخ قائمة)
  | 'trial'
  | 'active'
  | 'expiring_soon'
  | 'grace' // انتهى لكن داخل فترة السماح: العمل مستمر مع تنبيه
  | 'offline_grace' // تعذر التحقق، وآخر تحقق ناجح ما زال حديثاً
  | 'expired'
  | 'suspended'
  | 'device_limit'
  | 'user_limit';

export interface LicenseEvaluation {
  state: LicenseState;
  /** هل يُسمح بالعمل اليومي (بيع/مخزون)؟ */
  canWork: boolean;
  daysLeft: number | null;
  messageAr: string;
}

export const DEFAULT_GRACE_DAYS = 14;
export const OFFLINE_GRACE_DAYS = 30;
export const EXPIRING_SOON_DAYS = 14;

const DAY = 24 * 60 * 60 * 1000;

export function normalizeServerLicense(row: any): ServerLicense | null {
  if (!row || typeof row !== 'object' || !row.owner_id) return null;
  const rawStatus = String(row.status || '').toLowerCase();
  const status: LicenseStatus =
    rawStatus === 'suspended' || row.is_active === false
      ? 'suspended'
      : rawStatus === 'expired'
        ? 'expired'
        : rawStatus === 'trial' || String(row.plan || '').toLowerCase() === 'trial'
          ? 'trial'
          : 'active';
  const posInt = (v: any, fallback: number) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    ownerId: String(row.owner_id),
    plan: String(row.plan || 'trial'),
    status,
    isActive: row.is_active !== false,
    startsAt: row.starts_at || null,
    expiresAt: row.expires_at || null,
    maxDevices: posInt(row.max_devices, 3),
    maxUsers: posInt(row.max_users, 5),
    graceDays: (() => {
      const n = Math.floor(Number(row.grace_days));
      return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GRACE_DAYS;
    })(),
    deviceCount:
      row.device_count === undefined ? undefined : Math.max(0, Math.floor(Number(row.device_count)) || 0),
    userCount:
      row.user_count === undefined ? undefined : Math.max(0, Math.floor(Number(row.user_count)) || 0),
  };
}

export function evaluateLicense(
  server: ServerLicense | null,
  opts: { now?: number; lastVerifiedAt?: number | null; thisDeviceRegistered?: boolean } = {}
): LicenseEvaluation {
  const now = opts.now ?? Date.now();
  if (!server) {
    return {
      state: 'local',
      canWork: true,
      daysLeft: null,
      messageAr: 'النسخة تعمل بالترخيص المحلي. اربط حساب الصيدلية لتفعيل الاشتراك الخادمي.',
    };
  }
  if (server.status === 'suspended' || !server.isActive) {
    return {
      state: 'suspended',
      canWork: false,
      daysLeft: null,
      messageAr: 'اشتراك الصيدلية موقوف. تواصل مع مزوّد البرنامج لإعادة التفعيل؛ بياناتك محفوظة ولا تُحذف.',
    };
  }
  const expiresMs = server.expiresAt ? new Date(server.expiresAt).getTime() : NaN;
  const hasExpiry = Number.isFinite(expiresMs);
  const daysLeft = hasExpiry ? Math.ceil((expiresMs - now) / DAY) : null;

  if (
    server.deviceCount !== undefined &&
    server.deviceCount > server.maxDevices &&
    opts.thisDeviceRegistered === false
  ) {
    return {
      state: 'device_limit',
      canWork: false,
      daysLeft,
      messageAr: `تجاوزت حد الأجهزة في خطتك (${server.maxDevices}). أوقف جهازاً قديماً أو رقِّ الخطة.`,
    };
  }
  if (server.userCount !== undefined && server.userCount > server.maxUsers) {
    return {
      state: 'user_limit',
      canWork: true,
      daysLeft,
      messageAr: `عدد المستخدمين (${server.userCount}) تجاوز حد الخطة (${server.maxUsers}). رقِّ الخطة أو عطّل حساباً.`,
    };
  }

  if (hasExpiry && expiresMs < now) {
    const graceEnd = expiresMs + server.graceDays * DAY;
    if (now <= graceEnd) {
      const graceLeft = Math.max(0, Math.ceil((graceEnd - now) / DAY));
      return {
        state: 'grace',
        canWork: true,
        daysLeft,
        messageAr: `انتهى الاشتراك وأنت في فترة سماح (${graceLeft} يوم متبقٍ). جدّد الآن حتى لا يتوقف العمل.`,
      };
    }
    return {
      state: 'expired',
      canWork: false,
      daysLeft,
      messageAr: 'انتهى اشتراك الصيدلية وانتهت فترة السماح. جدّد الاشتراك لمتابعة العمل؛ بياناتك محفوظة.',
    };
  }

  if (daysLeft !== null && daysLeft <= EXPIRING_SOON_DAYS) {
    return {
      state: 'expiring_soon',
      canWork: true,
      daysLeft,
      messageAr: `اشتراكك ينتهي بعد ${daysLeft} يوم. جدّد مبكراً حتى لا ينقطع العمل.`,
    };
  }
  return {
    state: server.status === 'trial' ? 'trial' : 'active',
    canWork: true,
    daysLeft,
    messageAr:
      server.status === 'trial'
        ? 'أنت في الفترة التجريبية. فعّل الاشتراك قبل انتهائها لمتابعة العمل دون انقطاع.'
        : 'الاشتراك فعال.',
  };
}

/**
 * عند تعذر الوصول للخادم: نعتمد آخر تحقق ناجح محفوظ محلياً لمدة
 * OFFLINE_GRACE_DAYS، وبعدها نطلب اتصالاً للتحقق بدل قفل فوري.
 */
export function evaluateOffline(
  cached: { license: ServerLicense; verifiedAt: number } | null,
  now: number = Date.now()
): LicenseEvaluation {
  if (!cached) {
    return {
      state: 'local',
      canWork: true,
      daysLeft: null,
      messageAr: 'لم يتم التحقق من الاشتراك خادمياً بعد. العمل مستمر بالترخيص المحلي.',
    };
  }
  const ageDays = (now - cached.verifiedAt) / DAY;
  const base = evaluateLicense(cached.license, { now });
  if (ageDays <= OFFLINE_GRACE_DAYS) {
    if (base.state === 'active' || base.state === 'trial' || base.state === 'expiring_soon') {
      return {
        ...base,
        state: 'offline_grace',
        messageAr: 'تعذر التحقق من الاشتراك الآن (لا اتصال غالباً). العمل مستمر اعتماداً على آخر تحقق ناجح.',
      };
    }
    return base;
  }
  return {
    state: 'expired',
    canWork: false,
    daysLeft: base.daysLeft,
    messageAr: `مرّت أكثر من ${OFFLINE_GRACE_DAYS} يوم دون تحقق من الاشتراك. اتصل بالإنترنت مرة واحدة للتحقق.`,
  };
}

/** معرّف جهاز ثابت لكل نسخة صيدلية على هذا الجهاز (ليس سراً). */
export function getOrCreateDeviceId(instanceId: string): string {
  const key = `pharma_device_id_v1_inst_${instanceId}`;
  try {
    const existing = window.localStorage.getItem(key);
    if (existing) return existing;
    const id =
      'dev_' +
      (typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2) + Date.now().toString(36));
    window.localStorage.setItem(key, id);
    return id;
  } catch {
    return 'dev_ephemeral';
  }
}

const CACHE_PREFIX = 'pharma_license_cache_v1_inst_';

export function cacheVerifiedLicense(instanceId: string, license: ServerLicense): void {
  try {
    window.localStorage.setItem(
      CACHE_PREFIX + instanceId,
      JSON.stringify({ license, verifiedAt: Date.now() })
    );
  } catch {}
}

export function readCachedLicense(
  instanceId: string
): { license: ServerLicense; verifiedAt: number } | null {
  try {
    const raw = window.localStorage.getItem(CACHE_PREFIX + instanceId);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.license?.ownerId || typeof parsed.verifiedAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * عزل الصيدليات: نسخة محلية مربوطة بحساب مالك معيّن لا تُرفع لحساب
 * آخر بصمت. يعيد قراراً واضحاً للواجهة قبل أي مزامنة.
 */
export function evaluateAccountIsolation(input: {
  boundOwnerId?: string | null;
  currentOwnerId?: string | null;
  boundProjectRef?: string | null;
  currentProjectRef?: string | null;
}): { decision: 'ok' | 'first_bind' | 'blocked'; messageAr: string } {
  const { boundOwnerId, currentOwnerId, boundProjectRef, currentProjectRef } = input;
  if (!currentOwnerId) {
    return { decision: 'blocked', messageAr: 'سجّل الدخول بحساب الصيدلية أولاً قبل المزامنة.' };
  }
  if (boundProjectRef && currentProjectRef && boundProjectRef !== currentProjectRef) {
    return {
      decision: 'blocked',
      messageAr:
        'هذه النسخة مربوطة بمشروع Supabase آخر. لن تُرفع بياناتها لمشروع مختلف حتى لا تختلط بيانات صيدليتين. أنشئ نسخة صيدلية جديدة للمشروع الآخر.',
    };
  }
  if (!boundOwnerId) {
    return {
      decision: 'first_bind',
      messageAr: 'أول ربط: ستُربط هذه النسخة بحساب الصيدلية الحالي، وبعدها لن تُرفع لحساب آخر.',
    };
  }
  if (boundOwnerId !== currentOwnerId) {
    return {
      decision: 'blocked',
      messageAr:
        'هذه النسخة مربوطة بحساب صيدلية آخر. لن تُرفع بياناتها للحساب الحالي حتى لا تختلط البيانات. سجّل بالحساب الصحيح أو أنشئ نسخة جديدة.',
    };
  }
  return { decision: 'ok', messageAr: 'الحساب مطابق لربط هذه النسخة.' };
}

/** خطوات إعداد صيدلية جديدة (للواجهة والتوثيق). */
export const NEW_PHARMACY_ONBOARDING_STEPS_AR: string[] = [
  'أنشئ نسخة صيدلية جديدة من مدير النسخ وسمِّها باسم الصيدلية.',
  'أنشئ حساب Supabase خاصاً بالصيدلية (أو عضوية معزولة بـRLS) وشغّل سكربت المخطط الآمن.',
  'سجّل الدخول بحساب مالك الصيدلية واربط النسخة به — الربط الأول يثبّت العزل.',
  'فعّل الاشتراك من لوحة Supabase (جدول licenses) أو ابدأ بالفترة التجريبية.',
  'خذ نسخة احتياطية مشفرة أولى واحفظ كلمة مرورها بمكان آمن خارج الجهاز.',
  'أضف أجهزة/مستخدمي الصيدلية ضمن حدود الخطة، وجرّب البيع والمزامنة على جهازين.',
];
