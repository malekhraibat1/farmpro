/**
 * حرّاس مزامنة Supabase (دوال نقية قابلة للاختبار، بلا شبكة ولا تخزين):
 * التحقق من الرابط والمفتاح، رفض service_role، ربط الصيدلية بمشروعها
 * وحسابها، قفل مزامنة واحد، مؤشر صفحات ثابت، وحسم دور الخادم.
 */

export type SupabaseKeyRole = 'anon' | 'service_role' | 'authenticated' | 'unknown';

function base64UrlDecode(segment: string): string | null {
  try {
    const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    if (typeof atob === 'function') {
      const bin = atob(padded);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    }
    return null;
  } catch {
    return null;
  }
}

/** دور مفتاح Supabase من شكله فقط (لا يتحقق من التوقيع؛ الخادم يفعل) */
export function supabaseKeyRole(key: string): SupabaseKeyRole {
  const k = (key || '').trim();
  if (!k) return 'unknown';
  // الصيغ الجديدة: publishable = anon، secret = service_role
  if (k.startsWith('sb_publishable_')) return 'anon';
  if (k.startsWith('sb_secret_')) return 'service_role';
  const parts = k.split('.');
  if (parts.length !== 3) return 'unknown';
  const payloadText = base64UrlDecode(parts[1]);
  if (!payloadText) return 'unknown';
  try {
    const payload = JSON.parse(payloadText);
    if (payload?.role === 'anon') return 'anon';
    if (payload?.role === 'service_role') return 'service_role';
    if (payload?.role === 'authenticated') return 'authenticated';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** رمز مشروع Supabase من رابط API صحيح، أو null */
export function projectRefFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL((rawUrl || '').trim());
    const m = u.hostname.toLowerCase().match(/^([a-z0-9]{10,40})\.supabase\.co$/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export interface SupabaseConfigCheck {
  ok: boolean;
  projectRef?: string;
  role?: SupabaseKeyRole;
  error?: string;
}

/**
 * تحقق صارم قبل حفظ/استخدام إعداد Supabase:
 * رابط https لمشروع supabase.co حصراً (لا http، لا نطاق غريب، لا
 * مسارات/بيانات اعتماد مضمّنة)، ومفتاح anon/publishable حصراً.
 * مفتاح service_role يتجاوز RLS كلياً: رفضه هنا يمنع تسريبه في
 * المتصفح أو QR أو روابط المشاركة ولو أُلصق بالخطأ.
 */
export function validateSupabaseConfig(rawUrl: string, rawKey: string): SupabaseConfigCheck {
  const url = (rawUrl || '').trim();
  const key = (rawKey || '').trim();
  if (!url) return { ok: false, error: 'يرجى إدخال رابط مشروع Supabase.' };
  if (!key) return { ok: false, error: 'يرجى إدخال المفتاح العام (anon public key).' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'رابط Supabase غير صالح. الشكل الصحيح: https://[رمز-المشروع].supabase.co' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'رابط Supabase يجب أن يكون https حصراً.' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: 'رابط Supabase يجب ألا يحمل بيانات اعتماد أو معاملات إضافية.' };
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    return { ok: false, error: 'رابط Supabase يجب أن يكون رابط المشروع الأساسي فقط دون مسارات إضافية.' };
  }
  const projectRef = projectRefFromUrl(url);
  if (!projectRef) {
    return {
      ok: false,
      error: 'الرابط ليس رابط مشروع Supabase صحيحاً. الشكل الصحيح: https://[رمز-المشروع].supabase.co',
    };
  }
  const role = supabaseKeyRole(key);
  if (role === 'service_role') {
    return {
      ok: false,
      projectRef,
      role,
      error:
        'هذا مفتاح service_role السري الذي يتجاوز كل سياسات الأمان (RLS). لا يُحفظ ولا يُستخدم في البرنامج أبداً؛ استخدم مفتاح anon public فقط، وبدّل المفتاح السري من لوحة Supabase إن كنت شاركته.',
    };
  }
  if (role !== 'anon') {
    return {
      ok: false,
      projectRef,
      role,
      error: 'المفتاح المدخل ليس مفتاح anon public. انسخ المفتاح المسمى anon/public من Project Settings ثم API.',
    };
  }
  return { ok: true, projectRef, role };
}

/** بصمة غير سرية للإعداد (مشروع + تجزئة قصيرة للمفتاح) لكشف التبديل */
export function configFingerprint(url: string, key: string): string {
  const ref = projectRefFromUrl(url) || (url || '').trim().toLowerCase();
  const k = (key || '').trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < k.length; i++) {
    h ^= k.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${ref}:${h.toString(16).padStart(8, '0')}`;
}

/**
 * معاملات مشاركة QR/رابط: مفتاح anon المقصود فقط، وبعد التحقق الكامل.
 * أي مفتاح آخر (service_role/مجهول) أو رابط غير صالح يعيد null فلا
 * يُضمَّن في الرابط أصلاً. المفتاح العام وحده لا يفتح البيانات (RLS
 * يطلب تسجيل الدخول)، لكن الرابط يبقى حساساً ويُشارك مع أجهزة الصيدلية فقط.
 */
export function buildShareSyncParams(
  url: string,
  key: string
): { sync_url: string; sync_key: string } | null {
  const check = validateSupabaseConfig(url, key);
  if (!check.ok || check.role !== 'anon') return null;
  return { sync_url: (url || '').trim().replace(/\/+$/, ''), sync_key: (key || '').trim() };
}

export interface SyncBinding {
  boundProjectRef?: string;
  boundOwnerId?: string;
}

/**
 * ربط صيدلية محلية بمشروعها وحسابها: بعد أول مزامنة ناجحة يُحفظ
 * الربط، وأي مشروع/حساب مختلف بعدها يُرفض حتى يؤكد المستخدم صراحة
 * إعادة الربط، فلا تُرفع بيانات صيدلية لحساب شخصي ولا تُدمج
 * صيدليتان بصمت عند تبديل الحساب.
 */
export function evaluateSyncBinding(
  binding: SyncBinding | null | undefined,
  projectRef: string,
  ownerId: string
): { ok: boolean; error?: string } {
  if (binding?.boundProjectRef && binding.boundProjectRef !== projectRef) {
    return {
      ok: false,
      error: `هذه الصيدلية مربوطة بمشروع Supabase آخر (${binding.boundProjectRef}) وليس (${projectRef}). أُوقفت المزامنة حتى لا تُدمج صيدليتان؛ أكّد إعادة الربط صراحة من نافذة الربط إن كان التبديل مقصوداً.`,
    };
  }
  if (binding?.boundOwnerId && binding.boundOwnerId !== ownerId) {
    return {
      ok: false,
      error:
        'حساب Supabase المسجَّل دخوله مختلف عن الحساب المربوط بهذه الصيدلية. أُوقفت المزامنة حتى لا تُرفع بياناتها لحساب آخر أو تُدمج مع صيدلية أخرى؛ سجّل الدخول بالحساب الصحيح أو أكّد إعادة الربط صراحة.',
    };
  }
  return { ok: true };
}

/** هل تبديل الإعداد عن إعداد قائم يحتاج تأكيداً صريحاً؟ */
export function needsSwitchConfirmation(
  existing: { url?: string; anonKey?: string } | null | undefined,
  next: { url: string; anonKey: string }
): boolean {
  if (!existing?.url || !existing?.anonKey) return false;
  return configFingerprint(existing.url, existing.anonKey) !== configFingerprint(next.url, next.anonKey);
}

export type ServerRole = 'pharmacist' | 'accountant' | 'admin';

/**
 * دور الخادم من صف عضوية صريح فقط. لا عضوية = لا صلاحية (null)،
 * أبداً admin: حساب غريب سجّل دخوله لا يرث إدارة الصيدلية لمجرد
 * غياب صف عضويته. مالك الصيدلية يحتاج صف عضوية admin صريحاً
 * (سكربت SQL يملؤه للمالكين الحاليين من بياناتهم/تراخيصهم).
 */
export function resolveServerRole(
  rows: Array<{ user_id?: string; role?: string }> | null | undefined,
  uid: string
): ServerRole | null {
  if (!uid || !Array.isArray(rows)) return null;
  const mine = rows.find((r) => r && r.user_id === uid);
  if (!mine) return null;
  return mine.role === 'admin' || mine.role === 'accountant' || mine.role === 'pharmacist'
    ? mine.role
    : null;
}

/**
 * قفل مزامنة واحد لكل التطبيق: المزامنة اليدوية والدورية لا تعملان
 * معاً أبداً. طلب ثانٍ لنفس السياق (نفس الصيدلية/المشروع) ينضم
 * للمزامنة الجارية ويأخذ نتيجتها، وطلب لسياق مختلف يُرفض فوراً
 * بدل التلوث المتبادل.
 */
export class SyncLock {
  private current: { key: string; promise: Promise<unknown> } | null = null;

  get busy(): boolean {
    return this.current !== null;
  }

  get busyKey(): string | null {
    return this.current?.key ?? null;
  }

  async run<T>(key: string, fn: () => Promise<T>, blocked: () => T): Promise<T> {
    if (this.current) {
      if (this.current.key === key) return this.current.promise as Promise<T>;
      return blocked();
    }
    const promise = (async () => fn())();
    this.current = { key, promise };
    try {
      return await promise;
    } finally {
      if (this.current?.promise === promise) this.current = null;
    }
  }
}

/* ---------- سحب بصفحات بمؤشر ثابت ---------- */

export function pageRowKey(row: Record<string, unknown>, fields: string[]): string {
  return fields.map((f) => String(row?.[f] ?? '')).join('\u0000');
}

/** إزالة تكرار صفوف الصفحات (كتابة متزامنة قد تكرر صفاً بين صفحتين) */
export function dedupePagedRows<T extends Record<string, unknown>>(rows: T[], fields: string[]): T[] {
  const seen = new Map<string, T>();
  for (const row of rows || []) {
    const k = pageRowKey(row, fields);
    if (!seen.has(k)) seen.set(k, row);
  }
  return Array.from(seen.values());
}

function quoteCursorValue(value: unknown): string {
  const s = String(value ?? '');
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * مرشّح مؤشر PostgREST للصفحة التالية بعد آخر صف، بترتيب ثابت على
 * مفتاح فريد (id، أو collection+record_id للشواهد). المؤشر لا ينزاح
 * بإدخال/حذف صفوف قبله كما يفعل offset/range، فلا تكرار ولا فقدان
 * بسبب كتابة متزامنة أثناء السحب.
 */
export function cursorFilter(fields: string[], lastRow: Record<string, unknown>): string {
  if (fields.length === 1) {
    return `${fields[0]}.gt.${quoteCursorValue(lastRow[fields[0]])}`;
  }
  const [f1, f2] = fields;
  return `${f1}.gt.${quoteCursorValue(lastRow[f1])},and(${f1}.eq.${quoteCursorValue(lastRow[f1])},${f2}.gt.${quoteCursorValue(lastRow[f2])})`;
}
