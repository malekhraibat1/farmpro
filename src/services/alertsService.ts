/**
 * التنبيهات الذكية ومسودة طلب الشراء (دوال نقية قابلة للاختبار)
 *
 * يبني على الموجود ولا يكرّره:
 * - expiringBatches / reorderSuggestions في inventoryService تبقى كما هي
 *   (مرتجعات الشركات وقائمة النواقص الحالية).
 * - هنا طبقة موحّدة فوقها: تنبيهات مرتّبة بدرجة الخطورة تشمل قرب الانتهاء
 *   بنوافذ 30/60/90 يوماً، والنفاد، وقرب النفاد حسب معدل المبيعات الفعلي
 *   وأيام التغطية، والتشغيلات الراكدة بلا حركة، إضافة إلى مسودة طلب شراء
 *   قابلة للمراجعة والتعديل والتصدير (CSV / نص واتساب / طباعة من الواجهة).
 *
 * قواعد التواريخ (منسّقة دلالياً مع إصلاحات main في PR #6، دون اعتماد على
 * كود غير مدمج منه):
 * - كل حساب الأيام تقويمي بتوقيت Asia/Jerusalem: منتهية أمس = منتهية
 *   (daysLeft = -1)، تنتهي اليوم = 0 وتظهر «تنتهي اليوم»، وغداً = 1.
 *   لا إزاحة ساعة ولا UTC، ففاتورة فجر اليوم المحلي تدخل فترة المبيعات.
 * - فترة المبيعات periodDays يوماً تقويمياً تشمل اليوم ولا تطول يوماً
 *   (آخر 30 يوماً = من اليوم-29 إلى اليوم).
 * - تاريخ انتهاء تالف/غير حقيقي (مثل 2027-02-30) تنبيه صريح منفصل،
 *   والتشغيلة التالفة/المنتهية معزولة عن المخزون الفعّال وعن تكلفة
 *   التنبيهات ومسودة الطلب (لا تلوّث متوسط التكلفة).
 * - السائب (looseUnits) يُحسب فقط إن وُجدت تشغيلة صالحة غير منتهية
 *   (حتى لو كميتها صفر بعد فتحها)؛ إن كانت كل التشغيلات منتهية/تالفة
 *   فالسائب معزول ولا يُخفي النفاد — بانتظار ربط السائب بتشغيلته في #6.
 *
 * لا تنبيهات تداخل دوائي هنا عمداً.
 */
import { Medicine, MedicineBatch, SaleInvoice, StockMovement } from '../types';
import { normalizeMedicine, packSizeOf, sellableLooseUnits } from './inventoryService';
import { round2 } from './saleService';

const MS_DAY = 24 * 60 * 60 * 1000;

/** حدود حقول الواجهة (فترة المبيعات / أيام التغطية / كمية المسودة) */
export const ALERT_PERIOD_MIN = 7;
export const ALERT_PERIOD_MAX = 365;
export const ALERT_COVER_MIN = 7;
export const ALERT_COVER_MAX = 365;
export const DRAFT_QTY_MAX = 100000;

export type AlertKind =
  | 'expired' // تشغيلة منتهية وفيها كمية
  | 'invalid_date' // تشغيلة فيها كمية وتاريخ انتهائها تالف/غير حقيقي
  | 'expiry' // تشغيلة قريبة الانتهاء (30/60/90)
  | 'out_of_stock' // نافد
  | 'low_cover' // قرب النفاد: أيام التغطية قليلة حسب معدل البيع الفعلي
  | 'below_min' // تحت/عند الحد الأدنى دون معدل بيع كافٍ للحكم بالتغطية
  | 'stagnant'; // تشغيلة راكدة بلا حركة منذ مدة

export type AlertSeverity = 'critical' | 'high' | 'medium' | 'low';

export const SEVERITY_RANK: Record<AlertSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export const ALERT_KIND_LABELS: Record<AlertKind, string> = {
  expired: 'منتهي الصلاحية',
  invalid_date: 'تاريخ انتهاء تالف',
  expiry: 'قرب الانتهاء',
  out_of_stock: 'نافد',
  low_cover: 'قرب النفاد',
  below_min: 'تحت الحد الأدنى',
  stagnant: 'راكد بلا حركة',
};

export const SEVERITY_LABELS: Record<AlertSeverity, string> = {
  critical: 'حرج',
  high: 'عالية',
  medium: 'متوسطة',
  low: 'منخفضة',
};

export interface SmartAlert {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  /** درجة للترتيب داخل نفس الخطورة (الأعلى أولاً) */
  score: number;
  medicineId: string;
  medicineName: string;
  manufacturer: string;
  batchId?: string;
  batchNumber?: string;
  expiryDate?: string;
  /** أيام تقويمية حتى الانتهاء بتوقيت القدس (سالب = منتهية، 0 = اليوم) */
  daysLeft?: number;
  /** أصغر نافذة تنتمي إليها التشغيلة: 30 أو 60 أو 90 */
  expiryWindow?: 30 | 60 | 90;
  /** المخزون القابل للبيع بالعبوات (تشغيلات صالحة + سائب غير معزول) */
  stock: number;
  /** كمية التشغيلة المعنية بالعبوات (لتنبيهات التشغيلات) */
  quantity?: number;
  /** معدل البيع اليومي بالعبوات خلال فترة الحساب */
  dailyRate: number;
  /** أيام التغطية = المخزون ÷ المعدل اليومي (null = لا مبيعات صافية في الفترة) */
  coverDays: number | null;
  /** قيمة التكلفة المعرّضة للخطر/المجمّدة (من تشغيلات صالحة فقط) */
  valueAtCost: number;
  /** أيام بلا حركة (للراكد) */
  idleDays?: number;
  message: string;
}

export interface AlertsOptions {
  today?: Date;
  /** فترة حساب معدل المبيعات بالأيام (افتراضي 30، تُقصّ إلى 1..365) */
  periodDays?: number;
  /** تغطية أقل من هذا = قرب نفاد (افتراضي 14 يوماً) */
  lowCoverDays?: number;
  /** تغطية أقل من هذا = خطورة عالية (افتراضي 7 أيام) */
  criticalCoverDays?: number;
  /** بلا حركة منذ هذا العدد من الأيام = راكد (افتراضي 90) */
  stagnantDays?: number;
}

/* ------------------------------------------------------------------ */
/* تواريخ تقويمية بتوقيت Asia/Jerusalem                                */
/* ------------------------------------------------------------------ */

const jerusalemFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jerusalem',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** تاريخ اليوم التقويمي في القدس بصيغة YYYY-MM-DD لأي لحظة زمنية */
export function jerusalemDateString(d: Date): string {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '';
  const parts = jerusalemFmt.formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  const y = get('year');
  const m = get('month');
  const day = get('day');
  return y && m && day ? `${y}-${m}-${day}` : '';
}

/**
 * يتحقق أن النص تاريخ تقويمي حقيقي YYYY-MM-DD (يرفض 2027-02-30 و2027-99-99)
 * ويعيده كما هو، أو null إن كان تالفاً/ناقصاً.
 */
export function validCalendarDate(s: string | undefined | null): string | null {
  const d = (s || '').trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  const t = Date.UTC(y, mo - 1, da);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== da) {
    return null;
  }
  return d;
}

/** رقم اليوم التقويمي (للفروق الدقيقة بلا ساعات/مناطق زمنية) */
function dayNumber(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / MS_DAY;
}

function addDays(dateStr: string, delta: number): string {
  const t = new Date((dayNumber(dateStr) + delta) * MS_DAY);
  const mm = String(t.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(t.getUTCDate()).padStart(2, '0');
  return `${t.getUTCFullYear()}-${mm}-${dd}`;
}

/**
 * اليوم التقويمي (قدس) لطابع زمني مخزّن:
 * - مع منطقة زمنية (Z أو إزاحة): يُحوَّل للحظة ثم لتاريخ القدس.
 * - بلا منطقة («2026-10-15 10:00» أو تاريخ فقط): يُؤخذ كما هو محلياً.
 * يعيد null للتاريخ التالف/غير الحقيقي حتى لا يدخل أي حساب بصمت.
 */
export function localDayOfTimestamp(iso: string | undefined | null): string | null {
  const s = (iso || '').trim();
  if (!s) return null;
  const datePart = validCalendarDate(s);
  if (!datePart) return null;
  const rest = s.slice(10);
  if (!rest) return datePart;
  if (!/^[T ]\d{2}:\d{2}/.test(rest)) return null;
  const time = /(\d{2}):(\d{2})(?::(\d{2}))?/.exec(rest);
  if (!time || Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3] || 0) > 60) {
    return null;
  }
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const instant = new Date(s.replace(' ', 'T'));
    return Number.isNaN(instant.getTime()) ? null : jerusalemDateString(instant) || null;
  }
  return datePart;
}

/**
 * أيام تقويمية حتى الانتهاء بتوقيت القدس:
 * أمس = -1 (منتهية)، اليوم = 0، غداً = 1، وبعد 30 يوماً = 30 بالضبط.
 * null = تاريخ تالف/غير حقيقي.
 */
export function expiryDaysLeft(expiry: string | undefined, today: Date = new Date()): number | null {
  const exp = validCalendarDate(expiry);
  const todayStr = jerusalemDateString(today);
  if (!exp || !todayStr) return null;
  return dayNumber(exp) - dayNumber(todayStr);
}

function safeNonNeg(v: number | undefined | null): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** خيار أيام سليم: عدد صحيح ضمن 1..365 وإلا الافتراضي (NaN لا يكسر الحساب) */
function sanitizeDaysOpt(v: number | undefined, def: number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(365, Math.max(1, n));
}

/* ------------------------------------------------------------------ */
/* التحقق من حقول الواجهة (نصي أثناء الكتابة، تأكيد عند الانتهاء)      */
/* ------------------------------------------------------------------ */

export type DaysInputResult = { ok: true; value: number } | { ok: false; error: string };

/**
 * تحليل حقل أيام نصي: لا قفز أثناء الكتابة — الواجهة تُبقي النص كما هو
 * وتؤكّد عند فقدان التركيز/Enter؛ هنا فقط الحكم على القيمة المؤكَّدة.
 */
export function parseDaysInput(text: string, min: number, max: number, label = 'الأيام'): DaysInputResult {
  const s = (text || '').trim();
  if (!s) return { ok: false, error: `أدخل ${label} (بين ${min} و${max} يوماً).` };
  if (!/^\d+$/.test(s)) return { ok: false, error: `${label} يجب أن تكون عدداً صحيحاً بين ${min} و${max} يوماً.` };
  const value = Number(s);
  if (value < min || value > max) {
    return { ok: false, error: `${label} يجب أن تكون بين ${min} و${max} يوماً.` };
  }
  return { ok: true, value };
}

/** تحليل كمية مسودة نصية: صفر = استبعاد، وحد أعلى معقول ضد الخطأ المطبعي */
export function parseQtyInput(text: string): DaysInputResult {
  const s = (text || '').trim();
  if (!s) return { ok: false, error: 'أدخل الكمية (صفر = استبعاد الصنف).' };
  if (!/^\d+$/.test(s)) return { ok: false, error: 'الكمية يجب أن تكون عدداً صحيحاً غير سالب.' };
  const value = Number(s);
  if (value > DRAFT_QTY_MAX) return { ok: false, error: `الكمية أكبر من الحد المعقول (${DRAFT_QTY_MAX}).` };
  return { ok: true, value };
}

/**
 * محاولة نسخ صادقة: true فقط عند نجاح الكتابة فعلياً.
 * الواجهة تعرض بديلاً يدوياً عند false بدل رسالة نجاح كاذبة.
 */
export async function tryCopyText(
  text: string,
  write?: ((t: string) => Promise<void>) | null
): Promise<boolean> {
  if (!write) return false;
  try {
    await write(text);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* معدل المبيعات                                                       */
/* ------------------------------------------------------------------ */

/** عبوات مباعة في سطر فاتورة (تحويل الوحدات الصغرى إلى عبوات) */
function packsSold(quantity: number, saleUnit: 'pack' | 'sub' | undefined, med?: Medicine): number {
  if (saleUnit === 'sub') return quantity / (med ? packSizeOf(med) : 1);
  return quantity;
}

export interface SalesRate {
  /** صافي المبيع في الفترة بالعبوات (لا يقل عن صفر) */
  soldInPeriod: number;
  /** إجمالي المبيع الموجب في الفترة قبل خصم المرتجعات */
  grossSoldInPeriod: number;
  /** مرتجعات/كميات سالبة في الفترة بالعبوات (قيمة موجبة) */
  returnedInPeriod: number;
  dailyRate: number;
  lastSaleDate: string | null; // YYYY-MM-DD (بيع موجب فقط)
}

/**
 * معدل المبيعات الفعلي لكل صنف خلال آخر periodDays يوماً تقويمياً
 * (شاملة اليوم بتوقيت القدس، وفاتورة فجر اليوم تدخل).
 * - تُستبعد الفواتير المستقبلية أو تالفة التاريخ من المعدل وآخر بيع.
 * - الكميات السالبة (مرتجعات) تُخصم من الصافي لكن الصافي لا ينزل تحت
 *   الصفر، والإجمالي الموجب يبقى شاهد طلب حتى لا يُخفي مرتجعٌ تنبيهَ
 *   نفاد صنفٍ كان يبيع فعلاً.
 */
export function salesRateByMedicine(
  meds: Medicine[],
  sales: SaleInvoice[],
  opts: { periodDays?: number; today?: Date } = {}
): Map<string, SalesRate> {
  const periodDays = sanitizeDaysOpt(opts.periodDays, 30);
  const today = opts.today ?? new Date();
  const todayStr = jerusalemDateString(today);
  const since = todayStr ? addDays(todayStr, -(periodDays - 1)) : '';
  const medById = new Map(meds.map(m => [m.id, m]));
  const net = new Map<string, number>();
  const out = new Map<string, SalesRate>();
  for (const s of sales) {
    const day = localDayOfTimestamp(s.date);
    if (!day || !todayStr || day > todayStr) continue;
    for (const it of s.items || []) {
      const qty = Number(it.quantity);
      if (!Number.isFinite(qty) || qty === 0) continue;
      const packs = packsSold(qty, it.saleUnit, medById.get(it.medicineId));
      const cur =
        out.get(it.medicineId) ||
        { soldInPeriod: 0, grossSoldInPeriod: 0, returnedInPeriod: 0, dailyRate: 0, lastSaleDate: null };
      if (day >= since) {
        net.set(it.medicineId, (net.get(it.medicineId) || 0) + packs);
        if (packs > 0) cur.grossSoldInPeriod += packs;
        else cur.returnedInPeriod += -packs;
      }
      if (packs > 0 && (!cur.lastSaleDate || day > cur.lastSaleDate)) cur.lastSaleDate = day;
      out.set(it.medicineId, cur);
    }
  }
  for (const [id, v] of out.entries()) {
    v.soldInPeriod = round2(Math.max(0, net.get(id) || 0));
    v.grossSoldInPeriod = round2(v.grossSoldInPeriod);
    v.returnedInPeriod = round2(v.returnedInPeriod);
    v.dailyRate = v.soldInPeriod / periodDays;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* المخزون الفعّال والتكلفة الصالحة                                    */
/* ------------------------------------------------------------------ */

function batchesOf(m: Medicine): MedicineBatch[] {
  if (m.batches && m.batches.length > 0) return m.batches;
  return [
    {
      id: `${m.id}-b1`,
      batchNumber: m.batchNumber || 'B-1',
      expiryDate: m.expiryDate || '',
      quantity: Math.max(0, Math.floor(Number(m.stockQuantity) || 0)),
      purchasePrice: safeNonNeg(m.purchasePrice),
    },
  ];
}

function isValidUnexpired(b: MedicineBatch, today: Date): boolean {
  const d = expiryDaysLeft(b.expiryDate, today);
  return d !== null && d >= 0;
}

/**
 * المخزون الفعّال بالعبوات: تشغيلات صالحة غير منتهية فقط + سائب محوَّل
 * إن وُجدت تشغيلة صالحة (السائب معزول إن كل التشغيلات منتهية/تالفة).
 */
export function effectiveStock(m: Medicine, today: Date = new Date()): number {
  const batches = batchesOf(m);
  const valid = batches.filter(b => isValidUnexpired(b, today));
  const packs = valid.reduce((s, b) => s + Math.max(0, Math.floor(Number(b.quantity) || 0)), 0);
  // السائب الصالح فقط من تشغيلته الأصلية: سائب منتهٍ لا يُحسب حتى لو
  // وُجدت تشغيلة صالحة أخرى، والسائب القديم يُرحَّل قبل الحكم عليه.
  const loose = sellableLooseUnits(m, today) / packSizeOf(m);
  return round2(packs + loose);
}

/**
 * تكلفة عبوة من التشغيلات الصالحة غير المنتهية فقط (متوسط مرجّح بالكمية؛
 * وإن فرغت الكميات فأحدث تشغيلة صالحة استلاماً — كالنافد الذي سيُطلب).
 * المنتهي/التالف لا يدخلها أبداً؛ بلا أي تشغيلة صالحة تعيد 0.
 */
export function validUnitCost(m: Medicine, today: Date = new Date()): number {
  const valid = batchesOf(m).filter(b => isValidUnexpired(b, today));
  const stocked = valid.filter(b => Math.floor(Number(b.quantity) || 0) > 0);
  if (stocked.length > 0) {
    const qty = stocked.reduce((s, b) => s + Math.floor(Number(b.quantity) || 0), 0);
    const cost = stocked.reduce(
      (s, b) => s + Math.floor(Number(b.quantity) || 0) * safeNonNeg(b.purchasePrice),
      0
    );
    return qty > 0 ? round2(cost / qty) : 0;
  }
  if (valid.length > 0) {
    const newest = [...valid].sort((a, b) =>
      (validCalendarDate(b.receivedAt) || '').localeCompare(validCalendarDate(a.receivedAt) || '')
    )[0];
    return round2(safeNonNeg(newest.purchasePrice));
  }
  return 0;
}

function expiryWindowOf(daysLeft: number): 30 | 60 | 90 | null {
  if (daysLeft < 0) return null;
  if (daysLeft <= 30) return 30;
  if (daysLeft <= 60) return 60;
  if (daysLeft <= 90) return 90;
  return null;
}

/* ------------------------------------------------------------------ */
/* حساب التنبيهات                                                      */
/* ------------------------------------------------------------------ */

/**
 * حساب كل التنبيهات مرتّبة: الخطورة أولاً، ثم الدرجة، ثم الأقرب انتهاءً.
 * ملاحظات مقصودة لتجنّب الإغراق والتكرار:
 * - «نافد» فقط إن كان للصنف حد أدنى أو مبيعات موجبة في الفترة (صنف جديد
 *   فارغ بلا حد أدنى لا يولّد تنبيهاً) — مرتجع سالب لا يُخفيه.
 * - «تحت الحد الأدنى» لا يُضاف إن وُجد «قرب النفاد» لنفس الصنف.
 * - «راكد» على مستوى التشغيلة: مرجعها استلامها وحركاتها ومبيعاتها
 *   المخصّصة لها (allocations/رقم التشغيلة)؛ الجرد الشامل يمسّ الكل،
 *   والبيع غير المخصّص يُنسب للأقرب انتهاءً (FEFO) لا لكل التشغيلات.
 *   بلا مرجع زمني للتشغيلة لا نخمّن.
 */
export function computeAlerts(
  meds: Medicine[],
  sales: SaleInvoice[],
  movements: StockMovement[] = [],
  opts: AlertsOptions = {}
): SmartAlert[] {
  const today = opts.today ?? new Date();
  const todayStr = jerusalemDateString(today);
  const periodDays = sanitizeDaysOpt(opts.periodDays, 30);
  const lowCoverDays = sanitizeDaysOpt(opts.lowCoverDays, 14);
  const criticalCoverDays = sanitizeDaysOpt(opts.criticalCoverDays, 7);
  const stagnantDays = sanitizeDaysOpt(opts.stagnantDays, 90);
  const rates = salesRateByMedicine(meds, sales, { periodDays, today });

  // مراجع حركة على مستوى التشغيلة / الصنف
  const batchMovementDay = new Map<string, string>(); // medId|batchNumber -> يوم
  const stocktakeDay = new Map<string, string>(); // جرد شامل يمسّ كل التشغيلات
  const unattributedMoveDay = new Map<string, string>(); // حركة بيع بلا تشغيلة
  const keepMax = (map: Map<string, string>, key: string, day: string) => {
    const cur = map.get(key);
    if (!cur || day > cur) map.set(key, day);
  };
  for (const mv of movements) {
    const day = localDayOfTimestamp(mv.date);
    if (!day || !todayStr || day > todayStr) continue; // مستقبلي/تالف لا يُخفي ركوداً
    if (mv.batchNumber) keepMax(batchMovementDay, `${mv.medicineId}|${mv.batchNumber}`, day);
    else if (mv.type === 'stocktake') keepMax(stocktakeDay, mv.medicineId, day);
    else if (mv.type === 'sale' || mv.type === 'adjustment') {
      keepMax(unattributedMoveDay, mv.medicineId, day);
    }
    // purchase/bonus/supplier_return/write_off بلا تشغيلة: لا تعني حركة
    // تشغيلة قديمة بعينها، فلا تُلغي ركودها.
  }
  // مبيعات مخصّصة لتشغيلة (allocations) وبيع غير مخصّص (يُنسب FEFO)
  const batchSaleDay = new Map<string, string>(); // medId|batchId -> يوم
  const unattributedSaleDay = new Map<string, string>();
  for (const s of sales) {
    const day = localDayOfTimestamp(s.date);
    if (!day || !todayStr || day > todayStr) continue;
    for (const it of s.items || []) {
      if (!(Number(it.quantity) > 0)) continue;
      const allocs = (it.allocations || []).filter(a => a.packs > 0 || a.units > 0);
      if (allocs.length > 0) {
        for (const a of allocs) keepMax(batchSaleDay, `${it.medicineId}|${a.batchId}`, day);
      } else {
        keepMax(unattributedSaleDay, it.medicineId, day);
      }
    }
  }

  const alerts: SmartAlert[] = [];

  for (const raw of meds) {
    const m = normalizeMedicine(raw);
    const rate = rates.get(m.id);
    const dailyRate = rate?.dailyRate ?? 0;
    const grossSold = rate?.grossSoldInPeriod ?? 0;
    const stock = effectiveStock(m, today);
    const coverDays = dailyRate > 0 ? round2(stock / dailyRate) : null;
    const minQuantity = safeNonNeg(m.minQuantity);
    const base = {
      medicineId: m.id,
      medicineName: m.tradeName,
      manufacturer: m.manufacturer?.trim() || 'غير محدد',
      stock,
      dailyRate: round2(dailyRate),
      coverDays,
    };

    const batches = m.batches || [];
    const stockedValid = batches.filter(
      b => Math.floor(Number(b.quantity) || 0) > 0 && isValidUnexpired(b, today)
    );
    const earliestValid = [...stockedValid].sort((a, b) =>
      (validCalendarDate(a.expiryDate) || '').localeCompare(validCalendarDate(b.expiryDate) || '')
    )[0];

    // --- تنبيهات التشغيلات: تالف، انتهاء، ركود ---
    batches.forEach((b, idx) => {
      const qty = Math.max(0, Math.floor(Number(b.quantity) || 0));
      if (qty <= 0) return;
      const value = round2(qty * safeNonNeg(b.purchasePrice));
      const daysLeft = expiryDaysLeft(b.expiryDate, today);
      const batchBase = {
        ...base,
        batchId: b.id,
        batchNumber: b.batchNumber,
        expiryDate: b.expiryDate,
        quantity: qty,
        valueAtCost: value,
      };
      if (daysLeft === null) {
        alerts.push({
          ...batchBase,
          id: `invalid_date:${m.id}:${b.id}:${idx}`,
          kind: 'invalid_date',
          severity: 'critical',
          score: 950,
          message: `تشغيلة ${b.batchNumber || '-'} تاريخ انتهائها تالف/غير حقيقي (${b.expiryDate || 'فارغ'}) وفيها ${qty} عبوة — معزولة عن البيع والمخزون الفعّال حتى تُصحَّح بياناتها.`,
        });
        return;
      }
      if (daysLeft < 0) {
        alerts.push({
          ...batchBase,
          id: `expired:${m.id}:${b.id}:${idx}`,
          kind: 'expired',
          severity: 'critical',
          score: 1000 + Math.min(365, -daysLeft),
          daysLeft,
          message:
            daysLeft === -1
              ? `تشغيلة ${b.batchNumber || '-'} انتهت أمس (${b.expiryDate}) وفيها ${qty} عبوة — أخرجها من البيع ورتّب إتلافها/إرجاعها.`
              : `تشغيلة ${b.batchNumber || '-'} منتهية منذ ${-daysLeft} يوم (${b.expiryDate}) وفيها ${qty} عبوة — أخرجها من البيع ورتّب إتلافها/إرجاعها.`,
        });
        return; // المنتهية لا تُنبَّه أيضاً كراكدة
      }
      const win = expiryWindowOf(daysLeft);
      if (win) {
        alerts.push({
          ...batchBase,
          id: `expiry:${m.id}:${b.id}:${idx}`,
          kind: 'expiry',
          severity: win === 30 ? 'high' : win === 60 ? 'medium' : 'low',
          score: (90 - daysLeft) * 2 + Math.min(100, value),
          daysLeft,
          expiryWindow: win,
          message:
            daysLeft === 0
              ? `تشغيلة ${b.batchNumber || '-'} تنتهي اليوم (${b.expiryDate}) وفيها ${qty} عبوة.`
              : daysLeft === 1
                ? `تشغيلة ${b.batchNumber || '-'} تنتهي غداً (${b.expiryDate}) وفيها ${qty} عبوة.`
                : `تشغيلة ${b.batchNumber || '-'} تنتهي بعد ${daysLeft} يوم (${b.expiryDate}) وفيها ${qty} عبوة.`,
        });
      }

      // راكد: مراجع هذه التشغيلة وحدها (+ جرد شامل، + بيع غير مخصّص
      // يُنسب للأقرب انتهاءً FEFO أو للتشغيلة الوحيدة ذات الكمية)
      const refs: (string | null | undefined)[] = [
        validCalendarDate(b.receivedAt),
        batchMovementDay.get(`${m.id}|${b.batchNumber}`),
        batchSaleDay.get(`${m.id}|${b.id}`),
        stocktakeDay.get(m.id),
      ];
      if (stockedValid.length === 1 || (earliestValid && earliestValid.id === b.id)) {
        refs.push(unattributedSaleDay.get(m.id), unattributedMoveDay.get(m.id));
        if (stockedValid.length === 1) refs.push(rate?.lastSaleDate);
      }
      const refDays = refs
        .filter((d): d is string => !!d && !!todayStr && d <= todayStr)
        .map(dayNumber);
      if (refDays.length > 0 && todayStr) {
        const idleDays = dayNumber(todayStr) - Math.max(...refDays);
        if (idleDays >= stagnantDays) {
          alerts.push({
            ...batchBase,
            id: `stagnant:${m.id}:${b.id}:${idx}`,
            kind: 'stagnant',
            severity: idleDays >= stagnantDays * 2 ? 'medium' : 'low',
            score: idleDays + Math.min(100, value),
            daysLeft,
            idleDays,
            message: `تشغيلة ${b.batchNumber || '-'} فيها ${qty} عبوة بلا حركة منذ ${idleDays} يوم — رأس مال مجمّد بقيمة ${value.toFixed(2)}.`,
          });
        }
      }
    });

    // --- تنبيهات الصنف: نفاد / قرب نفاد / حد أدنى ---
    const stockValue = round2(stock * validUnitCost(m, today));
    if (stock <= 0) {
      if (minQuantity > 0 || grossSold > 0) {
        alerts.push({
          ...base,
          id: `out:${m.id}`,
          kind: 'out_of_stock',
          severity: 'critical',
          score: 900 + Math.min(100, grossSold * 2),
          valueAtCost: 0,
          message:
            dailyRate > 0
              ? `نافد تماماً وكان يبيع بمعدل ${round2(dailyRate)} عبوة/يوم.`
              : grossSold > 0
                ? `نافد تماماً وباع ${round2(grossSold)} عبوة في الفترة (الصافي بعد المرتجعات صفر).`
                : `نافد تماماً (الحد الأدنى ${minQuantity} عبوة).`,
        });
      }
    } else if (coverDays !== null && coverDays <= lowCoverDays) {
      alerts.push({
        ...base,
        id: `cover:${m.id}`,
        kind: 'low_cover',
        severity: coverDays <= criticalCoverDays ? 'high' : 'medium',
        score: (lowCoverDays - coverDays) * 10 + Math.min(50, dailyRate * 5),
        valueAtCost: stockValue,
        message: `المخزون ${stock} عبوة يكفي ${coverDays} يوم فقط بمعدل بيع ${round2(dailyRate)} عبوة/يوم.`,
      });
    } else if (minQuantity > 0 && stock <= minQuantity) {
      alerts.push({
        ...base,
        id: `min:${m.id}`,
        kind: 'below_min',
        severity: stock <= minQuantity / 2 ? 'high' : 'medium',
        score: (minQuantity - stock) * 5,
        valueAtCost: stockValue,
        message: `المخزون ${stock} عبوة عند/تحت الحد الأدنى (${minQuantity}).`,
      });
    }
  }

  return alerts.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      b.score - a.score ||
      (a.daysLeft ?? Number.MAX_SAFE_INTEGER) - (b.daysLeft ?? Number.MAX_SAFE_INTEGER) ||
      a.medicineName.localeCompare(b.medicineName, 'ar')
  );
}

export interface AlertsSummary {
  total: number;
  bySeverity: Record<AlertSeverity, number>;
  byKind: Record<AlertKind, number>;
  /** عدد تشغيلات قرب الانتهاء في كل نافذة (تراكمي: نافذة 60 تشمل 30) */
  expiryWindows: { within30: number; within60: number; within90: number };
  /** قيمة تكلفة قرب الانتهاء فقط (المنتهي والتالف منفصلان أدناه) */
  expiryValueAtRisk: number;
  /** قيمة تكلفة المنتهي وحده */
  expiredValue: number;
  /** قيمة تكلفة التالف التاريخ وحده */
  invalidDateValue: number;
  /** قيمة الراكد دون عدّ مزدوج: تشغيلة محسوبة في قرب الانتهاء لا تُعاد هنا */
  stagnantValue: number;
}

export function summarizeAlerts(alerts: SmartAlert[]): AlertsSummary {
  const bySeverity: Record<AlertSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const byKind: Record<AlertKind, number> = {
    expired: 0,
    invalid_date: 0,
    expiry: 0,
    out_of_stock: 0,
    low_cover: 0,
    below_min: 0,
    stagnant: 0,
  };
  const expiryWindows = { within30: 0, within60: 0, within90: 0 };
  // تشغيلات محسوبة قيمتها في الانتهاء/قربه: لا تُحسب ثانية في الراكد
  const expiryBatchKeys = new Set(
    alerts
      .filter(a => a.kind === 'expired' || a.kind === 'expiry' || a.kind === 'invalid_date')
      .map(a => `${a.medicineId}|${a.batchId}`)
  );
  let expiryValueAtRisk = 0;
  let expiredValue = 0;
  let invalidDateValue = 0;
  let stagnantValue = 0;
  for (const a of alerts) {
    bySeverity[a.severity]++;
    byKind[a.kind]++;
    if (a.kind === 'expiry') expiryValueAtRisk += a.valueAtCost;
    if (a.kind === 'expired') expiredValue += a.valueAtCost;
    if (a.kind === 'invalid_date') invalidDateValue += a.valueAtCost;
    if (a.kind === 'stagnant' && !expiryBatchKeys.has(`${a.medicineId}|${a.batchId}`)) {
      stagnantValue += a.valueAtCost;
    }
    if (a.kind === 'expiry' && a.daysLeft !== undefined && a.daysLeft >= 0) {
      if (a.daysLeft <= 30) expiryWindows.within30++;
      if (a.daysLeft <= 60) expiryWindows.within60++;
      if (a.daysLeft <= 90) expiryWindows.within90++;
    }
  }
  return {
    total: alerts.length,
    bySeverity,
    byKind,
    expiryWindows,
    expiryValueAtRisk: round2(expiryValueAtRisk),
    expiredValue: round2(expiredValue),
    invalidDateValue: round2(invalidDateValue),
    stagnantValue: round2(stagnantValue),
  };
}

/* ------------------------------------------------------------------ */
/* مسودة طلب الشراء شبه التلقائية                                       */
/* ------------------------------------------------------------------ */

export type DraftReason = 'out_of_stock' | 'low_cover' | 'below_min';

export interface PurchaseDraftLine {
  medicineId: string;
  medicineName: string;
  strength?: string;
  barcode: string;
  manufacturer: string;
  stock: number;
  minQuantity: number;
  soldInPeriod: number;
  dailyRate: number;
  coverDays: number | null;
  /** الكمية المقترحة بالعبوات (قابلة للتعديل في الواجهة) */
  suggestedQty: number;
  unitCost: number;
  estimatedCost: number;
  reason: DraftReason;
  urgency: AlertSeverity;
}

export interface PurchaseDraft {
  generatedAt: string; // YYYY-MM-DD بتوقيت القدس
  periodDays: number;
  coverDays: number;
  lines: PurchaseDraftLine[];
  /** مجمّعة حسب الشركة المصنّعة/المورّد كما في قائمة النواقص الحالية */
  groups: Record<string, PurchaseDraftLine[]>;
  totalEstimatedCost: number;
}

export interface DraftOptions {
  today?: Date;
  periodDays?: number;
  /** أيام التغطية المستهدفة بعد الطلب (افتراضي 30، تُقصّ إلى 1..365) */
  coverDays?: number;
  /** إدراج ما تغطيته أقل من هذا حتى لو فوق الحد الأدنى (افتراضي 14) */
  lowCoverDays?: number;
}

/**
 * مسودة طلب من النواقص والمبيعات الفعلية:
 * الكمية المقترحة = تغطية coverDays يوماً بمعدل البيع الصافي الفعلي (أو
 * الحد الأدنى، أيهما أكبر) ناقص المخزون الفعّال الصالح فقط. تُدرج
 * الأصناف النافدة (ولو صافيها صفر بعد مرتجعات ما دامت باعت فعلاً)،
 * وتحت الحد الأدنى، وقليلة التغطية. الراكد وقرب الانتهاء وحدهما لا
 * يُدرجان. تكلفة السطر من التشغيلات الصالحة فقط.
 */
export function buildPurchaseDraft(
  meds: Medicine[],
  sales: SaleInvoice[],
  opts: DraftOptions = {}
): PurchaseDraft {
  const today = opts.today ?? new Date();
  const periodDays = sanitizeDaysOpt(opts.periodDays, 30);
  const coverDays = sanitizeDaysOpt(opts.coverDays, 30);
  const lowCoverDays = sanitizeDaysOpt(opts.lowCoverDays, 14);
  const rates = salesRateByMedicine(meds, sales, { periodDays, today });

  const lines: PurchaseDraftLine[] = [];
  for (const raw of meds) {
    const m = normalizeMedicine(raw);
    const rate = rates.get(m.id);
    const dailyRate = rate?.dailyRate ?? 0;
    const grossSold = rate?.grossSoldInPeriod ?? 0;
    const stock = effectiveStock(m, today);
    const cover = dailyRate > 0 ? round2(stock / dailyRate) : null;
    const minQuantity = safeNonNeg(m.minQuantity);

    let reason: DraftReason | null = null;
    if (stock <= 0 && (minQuantity > 0 || grossSold > 0)) reason = 'out_of_stock';
    else if (cover !== null && cover <= lowCoverDays) reason = 'low_cover';
    else if (minQuantity > 0 && stock <= minQuantity) reason = 'below_min';
    if (!reason) continue;

    const target = Math.max(Math.ceil(dailyRate * coverDays), minQuantity);
    let suggestedQty = Math.max(0, Math.ceil(target - stock));
    // نافد باع فعلاً لكن مرتجعاته صفّرت الصافي والحد الأدنى: عبوة واحدة
    // على الأقل حتى لا يختفي من المسودة، والكمية قابلة للتعديل/الاستبعاد.
    if (suggestedQty <= 0 && reason === 'out_of_stock' && grossSold > 0) suggestedQty = 1;
    if (suggestedQty <= 0) continue;

    const unitCost = validUnitCost(m, today);
    lines.push({
      medicineId: m.id,
      medicineName: m.tradeName,
      strength: m.strength,
      barcode: m.barcode || '',
      manufacturer: m.manufacturer?.trim() || 'غير محدد',
      stock,
      minQuantity,
      soldInPeriod: rate?.soldInPeriod ?? 0,
      dailyRate: round2(dailyRate),
      coverDays: cover,
      suggestedQty,
      unitCost,
      estimatedCost: round2(suggestedQty * unitCost),
      reason,
      urgency: reason === 'out_of_stock' ? 'critical' : cover !== null && cover <= 7 ? 'high' : 'medium',
    });
  }

  lines.sort(
    (a, b) =>
      SEVERITY_RANK[a.urgency] - SEVERITY_RANK[b.urgency] ||
      a.manufacturer.localeCompare(b.manufacturer, 'ar') ||
      a.medicineName.localeCompare(b.medicineName, 'ar')
  );

  const groups: Record<string, PurchaseDraftLine[]> = {};
  for (const l of lines) (groups[l.manufacturer] = groups[l.manufacturer] || []).push(l);

  return {
    generatedAt: jerusalemDateString(today),
    periodDays,
    coverDays,
    lines,
    groups,
    totalEstimatedCost: round2(lines.reduce((s, l) => s + l.estimatedCost, 0)),
  };
}

/**
 * تطبيق تعديلات المستخدم على الكميات (مراجعة المسودة):
 * يعيد أسطراً جديدة بالكميات المعدّلة وتكلفة محدّثة، دون تعديل الأصل.
 * الكمية صفر تعني استبعاد السطر من التصدير (يبقى ظاهراً في الواجهة).
 */
export function applyDraftOverrides(
  lines: PurchaseDraftLine[],
  overrides: Record<string, number>
): PurchaseDraftLine[] {
  return lines.map(l => {
    const q = overrides[l.medicineId];
    if (q === undefined) return l;
    const qty = Math.min(DRAFT_QTY_MAX, Math.max(0, Math.floor(Number(q) || 0)));
    return { ...l, suggestedQty: qty, estimatedCost: round2(qty * l.unitCost) };
  });
}

export function draftTotal(lines: PurchaseDraftLine[]): number {
  return round2(lines.reduce((s, l) => s + l.estimatedCost, 0));
}

function csvCell(v: string | number): string {
  let s = String(v ?? '');
  // حماية حقن صيغ Excel: خلية نصية تبدأ بـ = + - @ أو Tab/CR (ولو بعد
  // مسافات) تُسبق بفاصلة علوية فتُعرض نصاً لا صيغة. الأرقام لا تُمسّ.
  if (typeof v === 'string' && /^\s*[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV بترميز يفتحه إكسل بالعربية مباشرة (BOM + UTF-8)، أسطر الكمية صفر مستبعدة */
export function purchaseDraftToCsv(lines: PurchaseDraftLine[], currency = ''): string {
  const header = [
    'الشركة/المورّد',
    'الصنف',
    'التركيز',
    'الباركود',
    'المخزون الحالي (عبوة)',
    'الحد الأدنى',
    'المبيع في الفترة (عبوة)',
    'المعدل اليومي',
    'أيام التغطية الحالية',
    'الكمية المطلوبة (عبوة)',
    `سعر الشراء التقديري${currency ? ` (${currency})` : ''}`,
    `التكلفة التقديرية${currency ? ` (${currency})` : ''}`,
    'سبب الطلب',
  ];
  const reasonLabels: Record<DraftReason, string> = {
    out_of_stock: 'نافد',
    low_cover: 'قرب النفاد',
    below_min: 'تحت الحد الأدنى',
  };
  const rows = lines
    .filter(l => l.suggestedQty > 0)
    .map(l =>
      [
        l.manufacturer,
        l.medicineName,
        l.strength || '',
        l.barcode,
        l.stock,
        l.minQuantity,
        l.soldInPeriod,
        l.dailyRate,
        l.coverDays ?? '',
        l.suggestedQty,
        l.unitCost.toFixed(2),
        l.estimatedCost.toFixed(2),
        reasonLabels[l.reason],
      ]
        .map(csvCell)
        .join(',')
    );
  return '\uFEFF' + [header.map(csvCell).join(','), ...rows].join('\r\n') + '\r\n';
}

/**
 * نص طلبية جاهز للنسخ واللصق في واتساب — نفس نمط قائمة النواقص الحالية
 * (مجمّع حسب الشركة)، دون أي أرقام هواتف.
 */
export function purchaseDraftToWhatsAppText(
  lines: PurchaseDraftLine[],
  opts: { pharmacyName?: string; date?: string } = {}
): string {
  const date = opts.date || jerusalemDateString(new Date());
  const out: string[] = [`طلبية أدوية${opts.pharmacyName ? ` - ${opts.pharmacyName}` : ''} - ${date}`];
  const groups: Record<string, PurchaseDraftLine[]> = {};
  for (const l of lines) {
    if (l.suggestedQty <= 0) continue;
    (groups[l.manufacturer] = groups[l.manufacturer] || []).push(l);
  }
  for (const [mf, arr] of Object.entries(groups)) {
    out.push(`\n*${mf}*`);
    for (const l of arr) {
      out.push(`- ${l.medicineName}${l.strength ? ' ' + l.strength : ''}: ${l.suggestedQty}`);
    }
  }
  return out.join('\n');
}
