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
 * لا تنبيهات تداخل دوائي هنا عمداً.
 */
import { Medicine, SaleInvoice, StockMovement } from '../types';
import { daysUntil, normalizeMedicine, packSizeOf, sellablePacks } from './inventoryService';
import { round2 } from './saleService';

const MS_DAY = 24 * 60 * 60 * 1000;

export type AlertKind =
  | 'expired' // تشغيلة منتهية وفيها كمية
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
  /** أيام حتى الانتهاء (سالب = منتهية) */
  daysLeft?: number;
  /** أصغر نافذة تنتمي إليها التشغيلة: 30 أو 60 أو 90 */
  expiryWindow?: 30 | 60 | 90;
  /** المخزون القابل للبيع بالعبوات (مع السائب محوَّلاً لعبوات) */
  stock: number;
  /** كمية التشغيلة المعنية بالعبوات (لتنبيهات التشغيلات) */
  quantity?: number;
  /** معدل البيع اليومي بالعبوات خلال فترة الحساب */
  dailyRate: number;
  /** أيام التغطية = المخزون ÷ المعدل اليومي (null = لا مبيعات في الفترة) */
  coverDays: number | null;
  /** قيمة التكلفة المعرّضة للخطر/المجمّدة */
  valueAtCost: number;
  /** أيام بلا حركة (للراكد) */
  idleDays?: number;
  message: string;
}

export interface AlertsOptions {
  today?: Date;
  /** فترة حساب معدل المبيعات بالأيام (افتراضي 30) */
  periodDays?: number;
  /** تغطية أقل من هذا = قرب نفاد (افتراضي 14 يوماً) */
  lowCoverDays?: number;
  /** تغطية أقل من هذا = خطورة عالية (افتراضي 7 أيام) */
  criticalCoverDays?: number;
  /** بلا حركة منذ هذا العدد من الأيام = راكد (افتراضي 90) */
  stagnantDays?: number;
}

function dateOnly(iso: string | undefined): string {
  return (iso || '').slice(0, 10);
}

function parseDay(iso: string | undefined): number | null {
  const d = dateOnly(iso);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = new Date(`${d}T12:00:00`).getTime();
  return Number.isNaN(t) ? null : t;
}

/** عبوات مباعة في سطر فاتورة (تحويل الوحدات الصغرى إلى عبوات) */
function packsSold(quantity: number, saleUnit: 'pack' | 'sub' | undefined, med?: Medicine): number {
  if (saleUnit === 'sub') return quantity / (med ? packSizeOf(med) : 1);
  return quantity;
}

export interface SalesRate {
  soldInPeriod: number; // بالعبوات
  dailyRate: number;
  lastSaleDate: string | null; // YYYY-MM-DD
}

/**
 * معدل المبيعات الفعلي لكل صنف خلال آخر periodDays يوماً.
 * تُستبعد الفواتير المستقبلية التاريخ (أخطاء إدخال) من المعدل،
 * لكنها لا تُحتسب أيضاً كآخر بيع حتى لا تُخفي ركوداً حقيقياً.
 */
export function salesRateByMedicine(
  meds: Medicine[],
  sales: SaleInvoice[],
  opts: { periodDays?: number; today?: Date } = {}
): Map<string, SalesRate> {
  const periodDays = Math.max(1, opts.periodDays ?? 30);
  const today = opts.today ?? new Date();
  const todayStr = today.toISOString().split('T')[0];
  const since = new Date(today.getTime() - periodDays * MS_DAY).toISOString().split('T')[0];
  const medById = new Map(meds.map(m => [m.id, m]));
  const out = new Map<string, SalesRate>();
  for (const s of sales) {
    const day = dateOnly(s.date);
    if (!day || day > todayStr) continue;
    for (const it of s.items || []) {
      const cur = out.get(it.medicineId) || { soldInPeriod: 0, dailyRate: 0, lastSaleDate: null };
      if (day >= since) {
        cur.soldInPeriod += packsSold(it.quantity, it.saleUnit, medById.get(it.medicineId));
      }
      if (!cur.lastSaleDate || day > cur.lastSaleDate) cur.lastSaleDate = day;
      out.set(it.medicineId, cur);
    }
  }
  for (const v of out.values()) {
    v.soldInPeriod = round2(v.soldInPeriod);
    v.dailyRate = v.soldInPeriod / periodDays;
  }
  return out;
}

/** المخزون الفعّال بالعبوات: عبوات صالحة + سائب محوَّل */
export function effectiveStock(m: Medicine, today: Date = new Date()): number {
  const loose = Math.max(0, Math.floor(m.looseUnits || 0)) / packSizeOf(m);
  return round2(sellablePacks(m, today) + loose);
}

function expiryWindowOf(daysLeft: number): 30 | 60 | 90 | null {
  if (daysLeft <= 30) return 30;
  if (daysLeft <= 60) return 60;
  if (daysLeft <= 90) return 90;
  return null;
}

/**
 * حساب كل التنبيهات مرتّبة: الخطورة أولاً، ثم الدرجة، ثم الأقرب انتهاءً.
 * ملاحظات مقصودة لتجنّب الإغراق والتكرار:
 * - «نافد» فقط إن كان للصنف حد أدنى أو مبيعات في الفترة (صنف جديد فارغ
 *   بلا حد أدنى لا يولّد تنبيهاً).
 * - «تحت الحد الأدنى» لا يُضاف إن وُجد «قرب النفاد» لنفس الصنف.
 * - «راكد» يحتاج مرجعاً زمنياً (آخر حركة/بيع أو تاريخ استلام التشغيلة)؛
 *   بلا مرجع لا نخمّن.
 */
export function computeAlerts(
  meds: Medicine[],
  sales: SaleInvoice[],
  movements: StockMovement[] = [],
  opts: AlertsOptions = {}
): SmartAlert[] {
  const today = opts.today ?? new Date();
  const periodDays = Math.max(1, opts.periodDays ?? 30);
  const lowCoverDays = opts.lowCoverDays ?? 14;
  const criticalCoverDays = opts.criticalCoverDays ?? 7;
  const stagnantDays = opts.stagnantDays ?? 90;
  const rates = salesRateByMedicine(meds, sales, { periodDays, today });

  // آخر حركة مخزون لكل صنف (أي نوع: بيع/شراء/جرد... كلها «حركة»)
  const lastMovement = new Map<string, string>();
  for (const mv of movements) {
    const day = dateOnly(mv.date);
    if (!day) continue;
    const cur = lastMovement.get(mv.medicineId);
    if (!cur || day > cur) lastMovement.set(mv.medicineId, day);
  }

  const alerts: SmartAlert[] = [];

  for (const raw of meds) {
    const m = normalizeMedicine(raw);
    const rate = rates.get(m.id);
    const dailyRate = rate?.dailyRate ?? 0;
    const stock = effectiveStock(m, today);
    const coverDays = dailyRate > 0 ? round2(stock / dailyRate) : null;
    const base = {
      medicineId: m.id,
      medicineName: m.tradeName,
      manufacturer: m.manufacturer?.trim() || 'غير محدد',
      stock,
      dailyRate: round2(dailyRate),
      coverDays,
    };

    // --- تنبيهات التشغيلات: انتهاء وركود ---
    for (const b of m.batches || []) {
      if (b.quantity <= 0) continue;
      const daysLeft = daysUntil(b.expiryDate, today);
      const value = round2(b.quantity * b.purchasePrice);
      if (daysLeft < 0) {
        alerts.push({
          ...base,
          id: `expired:${b.id}`,
          kind: 'expired',
          severity: 'critical',
          score: 1000 + Math.min(365, -daysLeft),
          batchId: b.id,
          batchNumber: b.batchNumber,
          expiryDate: b.expiryDate,
          daysLeft,
          quantity: b.quantity,
          valueAtCost: value,
          message: `تشغيلة ${b.batchNumber || '-'} منتهية منذ ${-daysLeft} يوم وفيها ${b.quantity} عبوة — أخرجها من البيع ورتّب إتلافها/إرجاعها.`,
        });
        continue; // المنتهية لا تُنبَّه أيضاً كراكدة
      }
      const win = expiryWindowOf(daysLeft);
      if (win) {
        alerts.push({
          ...base,
          id: `expiry:${b.id}`,
          kind: 'expiry',
          severity: win === 30 ? 'high' : win === 60 ? 'medium' : 'low',
          score: (90 - daysLeft) * 2 + Math.min(100, value),
          batchId: b.id,
          batchNumber: b.batchNumber,
          expiryDate: b.expiryDate,
          daysLeft,
          expiryWindow: win,
          quantity: b.quantity,
          valueAtCost: value,
          message: `تشغيلة ${b.batchNumber || '-'} تنتهي بعد ${daysLeft} يوم (${b.expiryDate}) وفيها ${b.quantity} عبوة.`,
        });
      }

      // راكد: آخر مرجع حركة للصنف، وإلا تاريخ استلام التشغيلة
      const refs = [lastMovement.get(m.id), rate?.lastSaleDate || undefined, b.receivedAt]
        .map(parseDay)
        .filter((t): t is number => t !== null);
      if (refs.length > 0) {
        const lastRef = Math.max(...refs);
        const idleDays = Math.floor((today.getTime() - lastRef) / MS_DAY);
        if (idleDays >= stagnantDays) {
          alerts.push({
            ...base,
            id: `stagnant:${b.id}`,
            kind: 'stagnant',
            severity: idleDays >= stagnantDays * 2 ? 'medium' : 'low',
            score: idleDays + Math.min(100, value),
            batchId: b.id,
            batchNumber: b.batchNumber,
            expiryDate: b.expiryDate,
            daysLeft,
            quantity: b.quantity,
            valueAtCost: value,
            idleDays,
            message: `تشغيلة ${b.batchNumber || '-'} فيها ${b.quantity} عبوة بلا حركة منذ ${idleDays} يوم — رأس مال مجمّد بقيمة ${value.toFixed(2)}.`,
          });
        }
      }
    }

    // --- تنبيهات الصنف: نفاد / قرب نفاد / حد أدنى ---
    if (stock <= 0) {
      if (m.minQuantity > 0 || (rate?.soldInPeriod ?? 0) > 0) {
        alerts.push({
          ...base,
          id: `out:${m.id}`,
          kind: 'out_of_stock',
          severity: 'critical',
          score: 900 + Math.min(100, (rate?.soldInPeriod ?? 0) * 2),
          valueAtCost: 0,
          message:
            dailyRate > 0
              ? `نافد تماماً وكان يبيع بمعدل ${round2(dailyRate)} عبوة/يوم.`
              : `نافد تماماً (الحد الأدنى ${m.minQuantity} عبوة).`,
        });
      }
    } else if (coverDays !== null && coverDays <= lowCoverDays) {
      alerts.push({
        ...base,
        id: `cover:${m.id}`,
        kind: 'low_cover',
        severity: coverDays <= criticalCoverDays ? 'high' : 'medium',
        score: (lowCoverDays - coverDays) * 10 + Math.min(50, dailyRate * 5),
        valueAtCost: round2(stock * m.purchasePrice),
        message: `المخزون ${stock} عبوة يكفي ${coverDays} يوم فقط بمعدل بيع ${round2(dailyRate)} عبوة/يوم.`,
      });
    } else if (m.minQuantity > 0 && stock <= m.minQuantity) {
      alerts.push({
        ...base,
        id: `min:${m.id}`,
        kind: 'below_min',
        severity: stock <= m.minQuantity / 2 ? 'high' : 'medium',
        score: (m.minQuantity - stock) * 5,
        valueAtCost: round2(stock * m.purchasePrice),
        message: `المخزون ${stock} عبوة عند/تحت الحد الأدنى (${m.minQuantity}).`,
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
  /** قيمة تكلفة المنتهي + قرب الانتهاء */
  expiryValueAtRisk: number;
  /** قيمة تكلفة الراكد */
  stagnantValue: number;
}

export function summarizeAlerts(alerts: SmartAlert[]): AlertsSummary {
  const bySeverity: Record<AlertSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const byKind: Record<AlertKind, number> = {
    expired: 0,
    expiry: 0,
    out_of_stock: 0,
    low_cover: 0,
    below_min: 0,
    stagnant: 0,
  };
  const expiryWindows = { within30: 0, within60: 0, within90: 0 };
  let expiryValueAtRisk = 0;
  let stagnantValue = 0;
  for (const a of alerts) {
    bySeverity[a.severity]++;
    byKind[a.kind]++;
    if (a.kind === 'expired' || a.kind === 'expiry') expiryValueAtRisk += a.valueAtCost;
    if (a.kind === 'stagnant') stagnantValue += a.valueAtCost;
    if (a.kind === 'expiry' && a.daysLeft !== undefined) {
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
  generatedAt: string; // YYYY-MM-DD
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
  /** أيام التغطية المستهدفة بعد الطلب (افتراضي 30) */
  coverDays?: number;
  /** إدراج ما تغطيته أقل من هذا حتى لو فوق الحد الأدنى (افتراضي 14) */
  lowCoverDays?: number;
}

/**
 * مسودة طلب من النواقص والمبيعات الفعلية:
 * الكمية المقترحة = تغطية coverDays يوماً بمعدل البيع الفعلي (أو الحد
 * الأدنى، أيهما أكبر) ناقص المخزون الفعّال. تُدرج الأصناف النافدة،
 * وتحت الحد الأدنى، وقليلة التغطية. الراكد وقرب الانتهاء وحدهما لا
 * يُدرجان (لا نطلب المزيد مما لا يتحرك أو سينتهي).
 */
export function buildPurchaseDraft(
  meds: Medicine[],
  sales: SaleInvoice[],
  opts: DraftOptions = {}
): PurchaseDraft {
  const today = opts.today ?? new Date();
  const periodDays = Math.max(1, opts.periodDays ?? 30);
  const coverDays = Math.max(1, opts.coverDays ?? 30);
  const lowCoverDays = opts.lowCoverDays ?? 14;
  const rates = salesRateByMedicine(meds, sales, { periodDays, today });

  const lines: PurchaseDraftLine[] = [];
  for (const raw of meds) {
    const m = normalizeMedicine(raw);
    const rate = rates.get(m.id);
    const dailyRate = rate?.dailyRate ?? 0;
    const stock = effectiveStock(m, today);
    const cover = dailyRate > 0 ? round2(stock / dailyRate) : null;

    let reason: DraftReason | null = null;
    if (stock <= 0 && (m.minQuantity > 0 || (rate?.soldInPeriod ?? 0) > 0)) reason = 'out_of_stock';
    else if (cover !== null && cover <= lowCoverDays) reason = 'low_cover';
    else if (m.minQuantity > 0 && stock <= m.minQuantity) reason = 'below_min';
    if (!reason) continue;

    const target = Math.max(Math.ceil(dailyRate * coverDays), m.minQuantity > 0 ? m.minQuantity : 0);
    const suggestedQty = Math.max(0, Math.ceil(target - stock));
    if (suggestedQty <= 0) continue;

    lines.push({
      medicineId: m.id,
      medicineName: m.tradeName,
      strength: m.strength,
      barcode: m.barcode || '',
      manufacturer: m.manufacturer?.trim() || 'غير محدد',
      stock,
      minQuantity: m.minQuantity,
      soldInPeriod: rate?.soldInPeriod ?? 0,
      dailyRate: round2(dailyRate),
      coverDays: cover,
      suggestedQty,
      unitCost: round2(m.purchasePrice),
      estimatedCost: round2(suggestedQty * m.purchasePrice),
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
    generatedAt: today.toISOString().split('T')[0],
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
    const qty = Math.max(0, Math.floor(Number(q) || 0));
    return { ...l, suggestedQty: qty, estimatedCost: round2(qty * l.unitCost) };
  });
}

export function draftTotal(lines: PurchaseDraftLine[]): number {
  return round2(lines.reduce((s, l) => s + l.estimatedCost, 0));
}

function csvCell(v: string | number): string {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV بترميز يفتحه إكسل بالعربية مباشرة (BOM)، أسطر الكمية صفر مستبعدة */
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
  const date = opts.date || new Date().toISOString().split('T')[0];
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
