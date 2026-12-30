/**
 * منطق المخزون (دوال نقية قابلة للاختبار)
 * - التشغيلات (Batches) والصرف بنظام الأقدم انتهاءً أولاً (FEFO)
 * - البيع بالوحدة الصغرى (شريط/حبة) من عبوة مفتوحة
 * - البدائل بنفس المادة الفعالة، والبحث العربي المُطبَّع
 * - اقتراح النواقص، والمرتجعات للشركات، وسجل حركة المخزون
 */
import {
  BatchAllocation,
  InvoiceItem,
  LooseBatch,
  Medicine,
  MedicineBatch,
  MovementType,
  SaleInvoice,
  StockMovement,
} from '../types';
import { hasInvalidExpiry, isExpired, isFiniteNonNegative, isValidDateString, localDateString, round2, uid } from './saleService';

const MS_DAY = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* التطبيع والتجميع                                                    */
/* ------------------------------------------------------------------ */

export function packSizeOf(m: Pick<Medicine, 'unitsPerPack'>): number {
  const u = Math.floor(Number(m.unitsPerPack) || 1);
  return u >= 1 ? u : 1;
}

export function supportsRetail(m: Pick<Medicine, 'unitsPerPack'>): boolean {
  return packSizeOf(m) > 1;
}

export function subUnitPriceOf(m: Pick<Medicine, 'sellPrice' | 'unitsPerPack' | 'subUnitPrice'>): number {
  if (isFiniteNonNegative(m.subUnitPrice) && (m.subUnitPrice as number) > 0) return Math.max(0.01, round2(m.subUnitPrice as number));
  const sell = isFiniteNonNegative(m.sellPrice) ? m.sellPrice : 0;
  if (sell <= 0) return 0;
  // لا سعر صفر بالتقريب: عبوة بسعر صغير مقسومة على وحدات كثيرة تبقى 0.01 على الأقل
  return Math.max(0.01, round2(sell / packSizeOf(m)));
}

/** حد أدنى لسعر الوحدة الصغرى مشتق من حد العبوة (مقرّباً للأعلى حتى لا ينكسر الحد) */
export function minSubUnitPriceOf(m: Pick<Medicine, 'minSellPrice' | 'unitsPerPack'>): number {
  if (!isFiniteNonNegative(m.minSellPrice) || (m.minSellPrice as number) <= 0) return 0;
  return Math.ceil(((m.minSellPrice as number) / packSizeOf(m)) * 100) / 100;
}

const safeQty = (n: unknown): number => (Number.isFinite(n as number) ? Math.max(0, Math.floor(n as number)) : 0);
const safeMoney = (n: unknown): number => (isFiniteNonNegative(n) ? round2(n as number) : 0);

/**
 * ترحيل السائب القديم (رقم مجرد بلا تشغيلة) إلى looseBatches مربوطاً
 * بأقرب تشغيلة صالحة انتهاءً، فإن لم توجد فبتشغيلة الحقول المجمّعة؛
 * يبقى معزولاً عن البيع إن كان منتهياً/تالفاً. بدونه كان syncLoose
 * يمسح looseUnits القديم بصمت عند أي إعادة تجميع قبل التطبيع.
 */
export function migrateLegacyLoose(m: Medicine): Medicine {
  if (m.looseBatches && m.looseBatches.length > 0) return m;
  const loose = safeQty(m.looseUnits);
  if (loose <= 0) return { ...m, looseBatches: [] };
  const batches = m.batches || [];
  const sorted = [...batches].sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
  const origin =
    sorted.find(b => !isExpired(b.expiryDate)) ||
    batches.find(b => b.batchNumber === m.batchNumber && b.expiryDate === m.expiryDate) ||
    sorted[0];
  return {
    ...m,
    looseBatches: origin
      ? [{ batchId: origin.id, batchNumber: origin.batchNumber, expiryDate: origin.expiryDate, units: loose, unitCost: safeMoney(origin.purchasePrice) }]
      : [{ batchId: `${m.id}-loose-legacy`, batchNumber: m.batchNumber || 'سائب قديم', expiryDate: m.expiryDate || '', units: loose, unitCost: safeMoney(m.purchasePrice) }],
  };
}

/** يزامن looseUnits مع مجموع looseBatches وينظّف الأجزاء الفارغة/التالفة العدد */
export function syncLoose(m: Medicine): Medicine {
  const looseBatches = (m.looseBatches || [])
    .map(l => ({ ...l, units: safeQty(l.units), unitCost: safeMoney(l.unitCost) }))
    .filter(l => l.units > 0);
  return { ...m, looseBatches, looseUnits: looseBatches.reduce((sum, l) => sum + l.units, 0) };
}

/** يحسب الحقول المجمَّعة من التشغيلات */
export function recomputeAggregates(m: Medicine): Medicine {
  const batches = (m.batches || []).map(b => ({ ...b, quantity: safeQty(b.quantity), purchasePrice: safeMoney(b.purchasePrice) }));
  const withStock = batches.filter(b => b.quantity > 0);
  const stock = withStock.reduce((s, b) => s + b.quantity, 0);

  let expiry = m.expiryDate;
  let batchNumber = m.batchNumber;
  let cost = m.purchasePrice;

  if (withStock.length > 0) {
    const sorted = [...withStock].sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
    expiry = sorted[0].expiryDate;
    batchNumber = sorted[0].batchNumber;
    const totalCost = withStock.reduce((s, b) => s + b.quantity * b.purchasePrice, 0);
    cost = round2(totalCost / stock);
  } else if (batches.length > 0) {
    // لا كمية: نُبقي بيانات أحدث تشغيلة حتى لا يُعتبر الصنف الفارغ «منتهياً»
    const sorted = [...batches].sort((a, b) => b.expiryDate.localeCompare(a.expiryDate));
    expiry = sorted[0].expiryDate;
    batchNumber = sorted[0].batchNumber;
    cost = sorted[0].purchasePrice;
  }

  return syncLoose(migrateLegacyLoose({ ...m, batches, stockQuantity: stock, expiryDate: expiry, batchNumber, purchasePrice: cost }));
}

/** يضمن وجود التشغيلات (ترحيل البيانات القديمة) وقيماً سليمة للوحدات والسائب */
export function normalizeMedicine(m: Medicine): Medicine {
  let next: Medicine = { ...m };
  if (!next.batches || next.batches.length === 0) {
    next.batches = [
      {
        id: `${next.id}-b1`, // معرّف ثابت حتى لا يتغير بين القراءات
        batchNumber: next.batchNumber || 'B-1',
        expiryDate: next.expiryDate || '2099-12-31',
        quantity: safeQty(next.stockQuantity),
        purchasePrice: safeMoney(next.purchasePrice),
      },
    ];
  }
  // معرّفات تشغيلات مكررة (بيانات تالفة/استيراد): الأول يبقى، والباقي يُعاد ترقيمه
  // حتى لا يُخصم/يُجرَد نفس المعرّف مرتين بصمت.
  const seen = new Set<string>();
  next.batches = next.batches.map((b, i) => {
    let id = b.id || `${next.id}-b${i + 1}`;
    if (seen.has(id)) id = `${id}-dup${i + 1}`;
    seen.add(id);
    return { ...b, id };
  });
  next.unitsPerPack = packSizeOf(next);
  next = migrateLegacyLoose(next);
  return recomputeAggregates(next);
}

export function normalizeMedicines(list: Medicine[]): Medicine[] {
  return list.map(normalizeMedicine);
}

/* ------------------------------------------------------------------ */
/* الإتاحة والصرف                                                      */
/* ------------------------------------------------------------------ */

export function sellablePacks(m: Medicine, today: Date = new Date()): number {
  return (m.batches || [])
    .filter(b => !isExpired(b.expiryDate, today))
    .reduce((s, b) => s + Math.max(0, Math.floor(b.quantity)), 0);
}

/** المتاح للبيع بوحدة معيّنة (عبوات أو وحدات صغرى) */
/** سائب صالح للبيع فقط (تشغيلته الأصلية غير منتهية وتاريخها حقيقي) */
export function sellableLooseUnits(m: Medicine, today: Date = new Date()): number {
  const n = normalizeMedicine(m);
  return (n.looseBatches || []).filter(l => !isExpired(l.expiryDate, today)).reduce((s, l) => s + l.units, 0);
}

/** سائب معزول (منتهٍ أو تاريخ تالف) يحتاج إتلافاً/تصحيحاً ولا يُباع */
export function quarantinedLooseUnits(m: Medicine, today: Date = new Date()): number {
  const n = normalizeMedicine(m);
  return (n.looseBatches || []).filter(l => isExpired(l.expiryDate, today)).reduce((s, l) => s + l.units, 0);
}

export function availableQuantity(m: Medicine, unit: 'pack' | 'sub', today: Date = new Date()): number {
  const packs = sellablePacks(m, today);
  if (unit === 'pack') return packs;
  return packs * packSizeOf(m) + sellableLooseUnits(m, today);
}

export interface SellResult {
  ok: boolean;
  error?: string;
  medicine?: Medicine;
  allocations: BatchAllocation[];
  lineCost: number;
  packsDelta: number; // تغيّر العبوات السليمة (سالب)
  unitsDelta: number; // تغيّر الوحدات السائبة
}

const FAIL = (error: string): SellResult => ({
  ok: false,
  error,
  allocations: [],
  lineCost: 0,
  packsDelta: 0,
  unitsDelta: 0,
});

function fefoOrder(m: Medicine, today: Date): MedicineBatch[] {
  return (m.batches || [])
    .filter(b => b.quantity > 0 && !isExpired(b.expiryDate, today))
    .sort(
      (a, b) =>
        a.expiryDate.localeCompare(b.expiryDate) ||
        (a.receivedAt || '').localeCompare(b.receivedAt || '')
    );
}

/**
 * يصرف كمية من الدواء بنظام FEFO ويعيد الدواء المحدَّث والتخصيصات والتكلفة.
 * لا يعدّل المدخلات.
 */
export function sellFromMedicine(
  med: Medicine,
  quantity: number,
  unit: 'pack' | 'sub' = 'pack',
  today: Date = new Date()
): SellResult {
  const m = normalizeMedicine(med);
  if (!Number.isInteger(quantity) || quantity <= 0) return FAIL(`كمية "${m.tradeName}" غير صالحة.`);
  const u = packSizeOf(m);
  if (unit === 'sub' && u <= 1) return FAIL(`الصنف "${m.tradeName}" لا يُباع بالوحدة الصغرى.`);

  const batches = (m.batches || []).map(b => ({ ...b }));
  const looseBatches: LooseBatch[] = (m.looseBatches || []).map(l => ({ ...l }));
  const order = fefoOrder({ ...m, batches }, today);
  const allocMap = new Map<string, BatchAllocation>();
  const touch = (batchId: string, batchNumber: string, expiryDate: string, unitCost: number): BatchAllocation => {
    let a = allocMap.get(batchId);
    if (!a) {
      a = { batchId, batchNumber, expiryDate, packs: 0, units: 0, unitCost };
      allocMap.set(batchId, a);
    }
    return a;
  };

  const looseBefore = looseBatches.reduce((sum, l) => sum + l.units, 0);
  // السائب الصالح فقط، الأقدم انتهاءً أولاً؛ المنتهي/التالف معزول ولا يُصرف
  const looseOrder = looseBatches
    .filter(l => l.units > 0 && !isExpired(l.expiryDate, today))
    .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
  const sellableLoose = looseOrder.reduce((sum, l) => sum + l.units, 0);

  let lineCost = 0;
  let packsToTake = 0;
  let unitsFromOpened = 0;
  let unitsFromLoose = 0;

  if (unit === 'pack') {
    packsToTake = quantity;
  } else {
    unitsFromLoose = Math.min(sellableLoose, quantity);
    const remaining = quantity - unitsFromLoose;
    packsToTake = remaining > 0 ? Math.ceil(remaining / u) : 0;
    unitsFromOpened = remaining;
  }

  const totalAvailable = order.reduce((sum, b) => sum + b.quantity, 0);
  if (packsToTake > totalAvailable) {
    const have = unit === 'pack' ? totalAvailable : totalAvailable * u + sellableLoose;
    const quarantined = looseBefore - sellableLoose;
    return FAIL(
      `الكمية المطلوبة من "${m.tradeName}" (${quantity}) أكبر من المتاح للبيع (${have}) بعد استبعاد المنتهي.` +
        (unit === 'sub' && quarantined > 0 ? ` يوجد ${quarantined} وحدة سائبة معزولة (منتهية/تالفة التاريخ) لا يمكن بيعها.` : '')
    );
  }

  // 1) استهلاك السائب من تشغيلاته الأصلية (تكلفة وانتهاء كل جزء على حدة)
  let looseLeft = unitsFromLoose;
  for (const l of looseOrder) {
    if (looseLeft <= 0) break;
    const take = Math.min(l.units, looseLeft);
    l.units -= take;
    touch(l.batchId, l.batchNumber, l.expiryDate, l.unitCost).units += take;
    lineCost += take * (l.unitCost / u);
    looseLeft -= take;
  }

  // 2) فتح/صرف عبوات FEFO؛ بقية العبوة المفتوحة تبقى سائباً على تشغيلتها نفسها
  let left = packsToTake;
  let unitsLeftToCost = unitsFromOpened;
  for (const b of order) {
    if (left <= 0) break;
    const take = Math.min(b.quantity, left);
    const target = batches.find(x => x.id === b.id)!;
    target.quantity -= take;
    const a = touch(b.id, b.batchNumber, b.expiryDate, b.purchasePrice);
    a.packs += take;
    if (unit === 'pack') {
      lineCost += take * b.purchasePrice;
    } else {
      const unitsHere = Math.min(take * u, unitsLeftToCost);
      a.units += unitsHere;
      lineCost += unitsHere * (b.purchasePrice / u);
      unitsLeftToCost -= unitsHere;
      const leftover = take * u - unitsHere;
      if (leftover > 0) {
        const existing = looseBatches.find(l => l.batchId === b.id && l.expiryDate === b.expiryDate);
        if (existing) existing.units += leftover;
        else looseBatches.push({ batchId: b.id, batchNumber: b.batchNumber, expiryDate: b.expiryDate, units: leftover, unitCost: b.purchasePrice });
      }
    }
    left -= take;
  }

  const updated = recomputeAggregates({ ...m, batches, looseBatches });
  return {
    ok: true,
    medicine: updated,
    allocations: [...allocMap.values()],
    lineCost: round2(lineCost),
    packsDelta: -packsToTake,
    unitsDelta: (updated.looseUnits || 0) - looseBefore,
  };
}

/* ------------------------------------------------------------------ */
/* الشراء والمرتجعات والتسويات                                         */
/* ------------------------------------------------------------------ */

export interface ReceiveParams {
  batchNumber: string;
  expiryDate: string;
  quantity: number;
  unitCost: number;
  receivedAt?: string;
  supplierId?: string;
}

/** إضافة كمية كتشغيلة (أو دمجها في تشغيلة بنفس الرقم والتاريخ). يرمي خطأ عربياً عند مدخل تالف. */
export function receiveBatch(med: Medicine, p: ReceiveParams): Medicine {
  if (!isValidDateString(p.expiryDate)) throw new Error(`تاريخ انتهاء غير حقيقي (${p.expiryDate || 'فارغ'}): صحّح اليوم والشهر قبل الإدخال.`);
  if (!Number.isInteger(p.quantity) || p.quantity <= 0) throw new Error('كمية الاستلام يجب أن تكون عدداً صحيحاً أكبر من صفر.');
  if (!isFiniteNonNegative(p.unitCost)) throw new Error('تكلفة العبوة غير صالحة (رقم غير منتهٍ أو سالب).');
  const m = normalizeMedicine(med);
  const qty = p.quantity;
  const batches = (m.batches || []).map(b => ({ ...b }));
  const existing = batches.find(
    b => b.batchNumber === p.batchNumber && b.expiryDate === p.expiryDate
  );
  if (existing) {
    const totalQty = existing.quantity + qty;
    existing.purchasePrice =
      totalQty > 0
        ? round2((existing.quantity * existing.purchasePrice + qty * p.unitCost) / totalQty)
        : p.unitCost;
    existing.quantity = totalQty;
  } else {
    batches.push({
      id: uid('bat'),
      batchNumber: p.batchNumber || 'B-1',
      expiryDate: p.expiryDate,
      quantity: qty,
      purchasePrice: round2(p.unitCost),
      receivedAt: p.receivedAt || localDateString(),
      supplierId: p.supplierId,
    });
  }
  return recomputeAggregates({ ...m, batches });
}

/** إنقاص كمية تشغيلة (مرتجع لشركة، إتلاف، تسوية جرد) */
export function removeFromBatch(
  med: Medicine,
  batchId: string,
  packs: number
): { ok: boolean; error?: string; medicine?: Medicine } {
  const m = normalizeMedicine(med);
  if (!Number.isInteger(packs) || packs <= 0) return { ok: false, error: 'الكمية يجب أن تكون عدداً صحيحاً أكبر من صفر.' };
  const batches = (m.batches || []).map(b => ({ ...b }));
  const b = batches.find(x => x.id === batchId);
  if (!b) return { ok: false, error: 'التشغيلة غير موجودة.' };
  if (b.quantity < packs) return { ok: false, error: `الكمية المتاحة في التشغيلة ${b.quantity} فقط.` };
  b.quantity -= packs;
  return { ok: true, medicine: recomputeAggregates({ ...m, batches }) };
}

/** إنقاص سائب من تشغيلته الأصلية (إتلاف/مرتجع شركة للوحدات الصغرى) */
export function removeLooseUnits(
  med: Medicine,
  batchId: string,
  units: number
): { ok: boolean; error?: string; medicine?: Medicine; value: number } {
  const m = normalizeMedicine(med);
  if (!Number.isInteger(units) || units <= 0) return { ok: false, error: 'كمية السائب يجب أن تكون عدداً صحيحاً أكبر من صفر.', value: 0 };
  const looseBatches = (m.looseBatches || []).map(l => ({ ...l }));
  const l = looseBatches.find(x => x.batchId === batchId);
  if (!l) return { ok: false, error: 'لا يوجد سائب مرتبط بهذه التشغيلة.', value: 0 };
  if (l.units < units) return { ok: false, error: `السائب المتاح من هذه التشغيلة ${l.units} فقط.`, value: 0 };
  l.units -= units;
  return {
    ok: true,
    medicine: recomputeAggregates({ ...m, looseBatches }),
    value: round2(units * (l.unitCost / packSizeOf(m))),
  };
}

/** ضبط كمية تشغيلة على رقم محدد (نتيجة جرد) ويعيد الفرق؛ يرفض السالب/الكسري/NaN */
export function setBatchQuantity(
  med: Medicine,
  batchId: string,
  newQty: number
): { medicine: Medicine; delta: number } | null {
  if (!Number.isInteger(newQty) || newQty < 0) return null;
  const m = normalizeMedicine(med);
  const batches = (m.batches || []).map(b => ({ ...b }));
  const b = batches.find(x => x.id === batchId);
  if (!b) return null;
  const delta = newQty - b.quantity;
  b.quantity = newQty;
  return { medicine: recomputeAggregates({ ...m, batches }), delta };
}

/** ضبط سائب تشغيلة على رقم معدود (جرد) ويعيد الفرق وقيمة الفرق بالتكلفة */
export function setLooseQuantity(
  med: Medicine,
  batchId: string,
  newUnits: number
): { medicine: Medicine; delta: number; valueDelta: number } | null {
  if (!Number.isInteger(newUnits) || newUnits < 0) return null;
  const m = normalizeMedicine(med);
  const looseBatches = (m.looseBatches || []).map(l => ({ ...l }));
  const l = looseBatches.find(x => x.batchId === batchId);
  if (!l) {
    if (newUnits === 0) return { medicine: m, delta: 0, valueDelta: 0 };
    return null; // سائب معدود بلا تشغيلة أصلية: لا نخترع مصدراً
  }
  const delta = newUnits - l.units;
  l.units = newUnits;
  return {
    medicine: recomputeAggregates({ ...m, looseBatches }),
    delta,
    valueDelta: round2(delta * (l.unitCost / packSizeOf(m))),
  };
}

export interface StocktakeCount {
  medicineId: string;
  batchId: string;
  counted: number;
  /** counted للسائب بدل العبوات */
  loose?: boolean;
}

/** تحقق جرد صارم: تكرار تشغيلة، سالب، كسري، NaN — كلها أخطاء صريحة لا تسوية صامتة */
export function validateStocktakeCounts(counts: StocktakeCount[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const c of counts) {
    const key = `${c.medicineId}|${c.batchId}|${c.loose ? 'loose' : 'pack'}`;
    if (seen.has(key)) errors.push('تشغيلة مكررة في الجرد: كل تشغيلة تُجرَد مرة واحدة فقط حتى لا تُخصم مرتين.');
    seen.add(key);
    if (typeof c.counted !== 'number' || !Number.isFinite(c.counted)) errors.push('كمية معدودة غير رقمية (NaN/Infinity) في الجرد.');
    else if (c.counted < 0) errors.push('كمية معدودة سالبة في الجرد غير مقبولة.');
    else if (!Number.isInteger(c.counted)) errors.push('الكمية المعدودة كسرية: الجرد بالعبوات/الوحدات الكاملة فقط، قرّب أو عدّ الوحدات الصغرى في سطر السائب.');
  }
  return [...new Set(errors)];
}

export function makeMovement(p: {
  med: Pick<Medicine, 'id' | 'tradeName'>;
  type: MovementType;
  packsDelta: number;
  unitsDelta?: number;
  batchNumber?: string;
  reference?: string;
  note?: string;
  actor: string;
  date?: string;
  costValue?: number;
}): StockMovement {
  return {
    id: uid('mov'),
    date: p.date || new Date().toISOString(),
    medicineId: p.med.id,
    medicineName: p.med.tradeName,
    type: p.type,
    packsDelta: p.packsDelta,
    unitsDelta: p.unitsDelta || 0,
    batchNumber: p.batchNumber,
    reference: p.reference,
    note: p.note,
    recordedBy: p.actor,
    costValue: p.costValue !== undefined && Number.isFinite(p.costValue) ? round2(p.costValue) : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* البحث والبدائل                                                       */
/* ------------------------------------------------------------------ */

/** توحيد النص العربي/الإنجليزي للبحث: يتجاهل التشكيل وأشكال الألف والتاء المربوطة... */
export function normalizeSearch(input: string): string {
  return (input || '')
    .toString()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // التشكيل والتطويل
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchesQuery(m: Medicine, query: string): boolean {
  const q = normalizeSearch(query);
  if (!q) return true;
  const hay = normalizeSearch(
    [m.tradeName, m.genericName, m.barcode, m.manufacturer, m.strength, m.category].filter(Boolean).join(' ')
  );
  return q.split(' ').every(tok => hay.includes(tok));
}

/** بدائل بنفس المادة الفعالة وبمخزون متاح للبيع، الأرخص أولاً */
export function alternativesFor(med: Medicine, all: Medicine[], today: Date = new Date()): Medicine[] {
  const g = normalizeSearch(med.genericName);
  if (!g) return [];
  return all
    .filter(o => o.id !== med.id && normalizeSearch(o.genericName) === g && sellablePacks(o, today) > 0)
    .sort((a, b) => a.sellPrice - b.sellPrice);
}

/* ------------------------------------------------------------------ */
/* الصلاحية والمرتجعات للشركات                                          */
/* ------------------------------------------------------------------ */

export interface ExpiringBatch {
  medicine: Medicine;
  batch: MedicineBatch;
  daysLeft: number; // سالب = منتهية، -9999 = تاريخ تالف معزول
  value: number; // قيمة التكلفة (عبوات + سائب التشغيلة)
  looseUnits: number; // سائب مرتبط بهذه التشغيلة
  invalidExpiry: boolean;
}

/** أيام حتى الانتهاء بتاريخ محلي Asia/Jerusalem؛ التالف = -9999 (معزول، يظهر أولاً للتنبيه) */
export function daysUntil(expiry: string, today: Date = new Date()): number {
  if (!isValidDateString((expiry || '').slice(0, 10))) return -9999;
  const a = Date.parse(`${expiry.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${localDateString(today)}T00:00:00Z`);
  return Math.round((a - b) / MS_DAY);
}

/** التشغيلات ذات الكمية والتي ستنتهي خلال days يوماً (أو انتهت) */
export function expiringBatches(
  meds: Medicine[],
  days: number,
  today: Date = new Date(),
  includeExpired = true
): ExpiringBatch[] {
  const out: ExpiringBatch[] = [];
  for (const raw of meds) {
    const m = normalizeMedicine(raw);
    const batchIds = new Set<string>();
    for (const b of m.batches || []) {
      batchIds.add(b.id);
      const loose = (m.looseBatches || []).filter(l => l.batchId === b.id).reduce((sum, l) => sum + l.units, 0);
      if (b.quantity <= 0 && loose <= 0) continue;
      const d = daysUntil(b.expiryDate, today);
      if (d <= days && (includeExpired || d >= 0)) {
        out.push({
          medicine: m, batch: b, daysLeft: d, looseUnits: loose,
          invalidExpiry: hasInvalidExpiry(b.expiryDate),
          value: round2(b.quantity * b.purchasePrice + loose * (b.purchasePrice / packSizeOf(m))),
        });
      }
    }
    // سائب يتيم (تشغيلته حُذفت): يظهر للتنبيه/الإتلاف ولا يختفي
    for (const l of m.looseBatches || []) {
      if (batchIds.has(l.batchId) || l.units <= 0) continue;
      const d = daysUntil(l.expiryDate, today);
      if (d <= days && (includeExpired || d >= 0)) {
        out.push({
          medicine: m,
          batch: { id: l.batchId, batchNumber: l.batchNumber, expiryDate: l.expiryDate, quantity: 0, purchasePrice: l.unitCost },
          daysLeft: d, looseUnits: l.units, invalidExpiry: hasInvalidExpiry(l.expiryDate),
          value: round2(l.units * (l.unitCost / packSizeOf(m))),
        });
      }
    }
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft);
}

export function groupByManufacturer(list: ExpiringBatch[]): Record<string, ExpiringBatch[]> {
  const g: Record<string, ExpiringBatch[]> = {};
  for (const x of list) {
    const k = x.medicine.manufacturer?.trim() || 'غير محدد';
    (g[k] = g[k] || []).push(x);
  }
  return g;
}

/* ------------------------------------------------------------------ */
/* النواقص واقتراح الطلب                                                */
/* ------------------------------------------------------------------ */

export interface ReorderSuggestion {
  medicine: Medicine;
  soldInPeriod: number; // بالعبوات
  dailyRate: number;
  stock: number;
  suggestedQty: number;
  estimatedCost: number;
}

/** عبوات مباعة في الفاتورة (مع تحويل الوحدات الصغرى إلى عبوات) */
function packsSoldInItem(item: InvoiceItem, med?: Medicine): number {
  if (item.saleUnit === 'sub') {
    const u = med ? packSizeOf(med) : 1;
    return item.quantity / u;
  }
  return item.quantity;
}

export function reorderSuggestions(
  meds: Medicine[],
  sales: SaleInvoice[],
  opts: { periodDays?: number; coverDays?: number; today?: Date } = {}
): ReorderSuggestion[] {
  const periodDays = opts.periodDays ?? 30;
  const coverDays = opts.coverDays ?? 30;
  const today = opts.today ?? new Date();
  const since = localDateString(new Date(today.getTime() - periodDays * MS_DAY));
  const medById = new Map(meds.map(m => [m.id, m]));
  const sold = new Map<string, number>();
  for (const s of sales) {
    if ((s.date || '').slice(0, 10) < since) continue;
    for (const it of s.items) {
      sold.set(it.medicineId, (sold.get(it.medicineId) || 0) + packsSoldInItem(it, medById.get(it.medicineId)));
    }
  }
  const out: ReorderSuggestion[] = [];
  for (const raw of meds) {
    const m = normalizeMedicine(raw);
    const soldPacks = sold.get(m.id) || 0;
    const daily = soldPacks / periodDays;
    const stock = sellablePacks(m, today);
    const target = Math.max(Math.ceil(daily * coverDays), m.minQuantity > 0 ? m.minQuantity : 0);
    const needsOrder = stock <= m.minQuantity || stock < Math.ceil(daily * 7);
    const qty = Math.max(0, target - stock);
    if (needsOrder && qty > 0) {
      out.push({
        medicine: m,
        soldInPeriod: round2(soldPacks),
        dailyRate: round2(daily),
        stock,
        suggestedQty: qty,
        estimatedCost: round2(qty * m.purchasePrice),
      });
    }
  }
  return out.sort(
    (a, b) =>
      (a.medicine.manufacturer || '').localeCompare(b.medicine.manufacturer || '', 'ar') ||
      a.medicine.tradeName.localeCompare(b.medicine.tradeName, 'ar')
  );
}

/* ------------------------------------------------------------------ */
/* القيمة والربح                                                        */
/* ------------------------------------------------------------------ */

/** قيمة المخزون الصالح فقط: المنتهي/التالف مستبعد من القيمة ويُعرض منفصلاً، والسائب مشمول */
export function inventoryValue(
  meds: Medicine[],
  today: Date = new Date()
): { cost: number; retail: number; expiredCost: number; looseCost: number } {
  let cost = 0;
  let retail = 0;
  let expiredCost = 0;
  let looseCost = 0;
  for (const raw of meds) {
    const m = normalizeMedicine(raw);
    const u = packSizeOf(m);
    for (const b of m.batches || []) {
      if (isExpired(b.expiryDate, today)) {
        expiredCost += b.quantity * b.purchasePrice;
      } else {
        cost += b.quantity * b.purchasePrice;
        retail += b.quantity * safeMoney(m.sellPrice);
      }
    }
    for (const l of m.looseBatches || []) {
      const c = l.units * (l.unitCost / u);
      if (isExpired(l.expiryDate, today)) expiredCost += c;
      else {
        cost += c;
        looseCost += c;
        retail += l.units * subUnitPriceOf(m);
      }
    }
  }
  return { cost: round2(cost), retail: round2(retail), expiredCost: round2(expiredCost), looseCost: round2(looseCost) };
}

/**
 * تكلفة سطر فاتورة: من اللقطة المسجَّلة وقت البيع إن وُجدت،
 * وإلا (فواتير قديمة) من سعر الشراء الحالي للدواء.
 */
export function lineCostOf(item: InvoiceItem, med?: Medicine): number {
  if (typeof item.lineCost === 'number') return item.lineCost;
  if (!med) return 0;
  if (item.saleUnit === 'sub') return round2((med.purchasePrice / packSizeOf(med)) * item.quantity);
  return round2(med.purchasePrice * item.quantity);
}

/* ------------------------------------------------------------------ */
/* تطبيق فاتورة بيع على المخزون                                         */
/* ------------------------------------------------------------------ */

/**
 * يخصم أصناف الفاتورة من المخزون (FEFO) ويولّد حركات المخزون — ذرّياً:
 * أي فشل في أي سطر يعيد الأدوية الأصلية كما هي وبلا حركات،
 * فلا تُحفظ فاتورة بلا خصم ولا يُخصم جزء من سلة.
 */
export function applySaleToMedicines(
  medicines: Medicine[],
  items: InvoiceItem[],
  ctx: { invoiceNumber: string; actor: string; date?: string; today?: Date }
): { medicines: Medicine[]; movements: StockMovement[]; failures: string[]; items: InvoiceItem[] } {
  const byId = new Map(medicines.map(m => [m.id, m]));
  const movements: StockMovement[] = [];
  const failures: string[] = [];
  const outItems: InvoiceItem[] = [];
  for (const it of items) {
    const cur = byId.get(it.medicineId);
    if (!cur) {
      failures.push(`الصنف "${it.medicineName}" غير موجود في المخزون.`);
      continue;
    }
    const r = sellFromMedicine(cur, it.quantity, it.saleUnit || 'pack', ctx.today);
    if (!r.ok || !r.medicine) {
      failures.push(r.error || `تعذّر خصم "${it.medicineName}".`);
      continue;
    }
    byId.set(cur.id, r.medicine);
    outItems.push({ ...it, allocations: r.allocations, lineCost: r.lineCost });
    movements.push(
      makeMovement({
        med: cur,
        type: 'sale',
        packsDelta: r.packsDelta,
        unitsDelta: r.unitsDelta,
        batchNumber: r.allocations.map(a => a.batchNumber).join('، '),
        reference: ctx.invoiceNumber,
        note: `بيع ${it.quantity} ${it.saleUnit === 'sub' ? cur.subUnitName || 'وحدة' : 'عبوة'}`,
        actor: ctx.actor,
        date: ctx.date,
        costValue: r.lineCost,
      })
    );
  }
  if (failures.length > 0) {
    return { medicines, movements: [], failures, items };
  }
  return { medicines: medicines.map(m => byId.get(m.id) || m), movements, failures, items: outItems };
}

/* ------------------------------------------------------------------ */
/* مرتجع زبائن / إلغاء فاتورة بيع                                       */
/* ------------------------------------------------------------------ */

export interface CustomerReturnRequestLine {
  medicineId: string;
  saleUnit: 'pack' | 'sub';
  quantity: number;
}

export interface CustomerReturnResult {
  ok: boolean;
  errors: string[];
  medicines: Medicine[];
  movements: StockMovement[];
  /** الفاتورة بعد تحديث returnedQuantity والحالة (المبالغ يحدّثها المستدعي بالتسوية) */
  invoice: SaleInvoice;
  lines: { medicineId: string; medicineName: string; saleUnit: 'pack' | 'sub'; quantity: number; amount: number; cost: number }[];
  totalAmount: number;
  totalCost: number;
  warnings: string[];
}

/**
 * يعكس مرتجع زبون على المخزون للتشغيلات الأصلية نفسها (من allocations الفاتورة):
 * عبوات تعود لتشغيلتها، ووحدات صغرى تعود سائباً على تشغيلتها. يمنع المكرر/الزائد
 * عبر returnedQuantity التراكمي. ذرّي: أي خطأ = لا تغيير إطلاقاً.
 * المرتجع المنتهي الآن يعود معزولاً (لا يُباع) مع تحذير، لا يُرفض بصمت ولا يُصرف كصالح.
 */
export function applyCustomerReturn(
  medicines: Medicine[],
  invoice: SaleInvoice,
  requested: CustomerReturnRequestLine[],
  ctx: { actor: string; date?: string; today?: Date }
): CustomerReturnResult {
  const today = ctx.today || new Date();
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (): CustomerReturnResult => ({
    ok: false, errors, medicines, movements: [], invoice, lines: [], totalAmount: 0, totalCost: 0, warnings,
  });
  if (invoice.status === 'cancelled' || invoice.status === 'returned') {
    errors.push(`الفاتورة ${invoice.invoiceNumber} مُلغاة/مُرجعة بالكامل أصلاً، لا يمكن إرجاعها مرة أخرى.`);
    return fail();
  }
  if (!requested.length) { errors.push('اختر صنفاً واحداً على الأقل للإرجاع.'); return fail(); }

  // تجميع الطلبات المكررة لنفس السطر قبل التحقق من الحد
  const reqMap = new Map<string, CustomerReturnRequestLine>();
  for (const r of requested) {
    if (!Number.isInteger(r.quantity) || r.quantity <= 0) { errors.push('كمية مرتجع غير صالحة (عدد صحيح أكبر من صفر).'); continue; }
    const key = `${r.medicineId}|${r.saleUnit}`;
    const prev = reqMap.get(key);
    reqMap.set(key, prev ? { ...prev, quantity: prev.quantity + r.quantity } : { ...r });
  }
  if (errors.length) return fail();

  const byId = new Map(medicines.map(m => [m.id, normalizeMedicine(m)]));
  const movements: StockMovement[] = [];
  const lines: CustomerReturnResult['lines'] = [];
  const updatedItems = invoice.items.map(it => ({ ...it }));
  // نسبة صافي الفاتورة (خصم+ضريبة) لتسعير المرتجع كما دفعه الزبون فعلاً
  const netRatio = invoice.totalAmount > 0 ? invoice.finalAmount / invoice.totalAmount : 1;

  for (const req of reqMap.values()) {
    const idx = updatedItems.findIndex(it => it.medicineId === req.medicineId && (it.saleUnit || 'pack') === req.saleUnit);
    if (idx < 0) { errors.push('صنف مطلوب إرجاعه غير موجود في هذه الفاتورة.'); continue; }
    const item = updatedItems[idx];
    const already = item.returnedQuantity || 0;
    if (already + req.quantity > item.quantity) {
      errors.push(`مرتجع "${item.medicineName}" (${req.quantity}) يتجاوز المتبقي القابل للإرجاع (${item.quantity - already} من أصل ${item.quantity}).`);
      continue;
    }
    const med = byId.get(req.medicineId);
    if (!med) { errors.push(`الصنف "${item.medicineName}" حُذف من المخزون: لا يمكن إرجاعه تلقائياً، أعد إنشاءه أولاً.`); continue; }
    const u = packSizeOf(med);
    const batches = (med.batches || []).map(b => ({ ...b }));
    const looseBatches: LooseBatch[] = (med.looseBatches || []).map(l => ({ ...l }));
    let cost = 0;

    const allocations = item.allocations && item.allocations.length
      ? item.allocations
      : [{ batchId: `${med.id}-b1`, batchNumber: med.batchNumber || 'B-1', expiryDate: med.expiryDate, packs: req.saleUnit === 'pack' ? item.quantity : 0, units: req.saleUnit === 'sub' ? item.quantity : 0, unitCost: med.purchasePrice }];
    // شريحة التخصيصات المقابلة لهذا المرتجع (بعد ما أُرجع سابقاً) حتى تعود كل كمية لتشغيلتها
    let skip = already;
    let left = req.quantity;
    for (const a of allocations) {
      if (left <= 0) break;
      const allocQty = req.saleUnit === 'pack' ? a.packs : a.units;
      if (allocQty <= 0) continue;
      const skippedHere = Math.min(skip, allocQty);
      skip -= skippedHere;
      const take = Math.min(allocQty - skippedHere, left);
      if (take <= 0) continue;
      left -= take;
      cost += req.saleUnit === 'pack' ? take * a.unitCost : take * (a.unitCost / u);
      if (isExpired(a.expiryDate, today)) {
        warnings.push(`"${item.medicineName}" من تشغيلة ${a.batchNumber} منتهية/تالفة التاريخ الآن: عادت معزولة عن البيع للإتلاف أو الإرجاع للشركة.`);
      }
      if (req.saleUnit === 'pack') {
        let batch = batches.find(b => b.id === a.batchId);
        if (!batch) {
          batch = { id: a.batchId, batchNumber: a.batchNumber, expiryDate: a.expiryDate, quantity: 0, purchasePrice: a.unitCost };
          batches.push(batch);
        }
        batch.quantity += take;
      } else {
        const existing = looseBatches.find(l => l.batchId === a.batchId && l.expiryDate === a.expiryDate);
        if (existing) existing.units += take;
        else looseBatches.push({ batchId: a.batchId, batchNumber: a.batchNumber, expiryDate: a.expiryDate, units: take, unitCost: a.unitCost });
      }
    }
    if (left > 0) {
      errors.push(`تخصيصات تشغيلات "${item.medicineName}" في الفاتورة لا تغطي كمية المرتجع: راجع الفاتورة يدوياً.`);
      continue;
    }
    const updatedMed = recomputeAggregates({ ...med, batches, looseBatches });
    byId.set(med.id, updatedMed);
    item.returnedQuantity = already + req.quantity;
    const amount = round2(req.quantity * item.unitPrice * netRatio);
    lines.push({ medicineId: med.id, medicineName: item.medicineName, saleUnit: req.saleUnit, quantity: req.quantity, amount, cost: round2(cost) });
    movements.push(makeMovement({
      med, type: 'customer_return',
      packsDelta: req.saleUnit === 'pack' ? req.quantity : 0,
      unitsDelta: req.saleUnit === 'sub' ? req.quantity : 0,
      batchNumber: allocations.map(a => a.batchNumber).join('، '),
      reference: invoice.invoiceNumber,
      note: `مرتجع زبون ${req.quantity} ${req.saleUnit === 'sub' ? med.subUnitName || 'وحدة' : 'عبوة'} من فاتورة ${invoice.invoiceNumber}`,
      actor: ctx.actor, date: ctx.date, costValue: round2(cost),
    }));
  }
  if (errors.length) return fail();

  const fullyReturned = updatedItems.every(it => (it.returnedQuantity || 0) >= it.quantity);
  const anyReturned = updatedItems.some(it => (it.returnedQuantity || 0) > 0);
  return {
    ok: true, errors: [], warnings,
    medicines: medicines.map(m => byId.get(m.id) || m),
    movements,
    invoice: { ...invoice, items: updatedItems, status: fullyReturned ? 'returned' : anyReturned ? 'partially_returned' : invoice.status },
    lines,
    totalAmount: round2(lines.reduce((sum, l) => sum + l.amount, 0)),
    totalCost: round2(lines.reduce((sum, l) => sum + l.cost, 0)),
  };
}
