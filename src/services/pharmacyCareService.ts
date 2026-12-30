/**
 * منطق «خدمات الصيدلية» — دوال نقية قابلة للاختبار + حفظ محلي مستقل.
 *
 * التخزين: مفتاح localStorage مستقل لكل نسخة صيدلية
 * (`pharma_care_v1` أو `pharma_care_v1_inst_<id>`). يعمل دون إنترنت.
 * - الاستيراد/الاستعادة: تحقق مخطط وعناصر كامل (validateCareData) قبل أي
 *   استبدال؛ ملف ناقص/خاطئ/{} يُرفض ولا يمسح شيئاً.
 * - التلف عند الفتح: الأصل يُحفظ في مفتاح نسخة تالفة للاسترداد ولا يُمحى
 *   بحفظ فارغ (loadCareDataResult + الواجهة لا تحفظ عند الفتح).
 * - فشل الحفظ يُرجع خطأ صريحاً (saveCareData) — لا نجاح كاذب.
 * - تدخل البيانات في النسخة الاحتياطية المشفّرة العامة وresetToDefault
 *   عبر storage.ts. ربط المزامنة مؤجل لما بعد دمج فرع المزامنة (#4)
 *   حتى لا نعتمد بنيته قبل استقرارها — وثّق في وصف PR.
 * - التواريخ YYYY-MM-DD بتوقيت Asia/Jerusalem وبلا إزاحة يوم.
 *
 * حدود طبية: لا تنبيهات تداخل دوائي ولا تفسير قياسات ولا معلومات طبية.
 */
import type {
  DeliveryOrder,
  HealthReading,
  InsuranceClaim,
  LoyaltyTxn,
  PatientProfile,
  PharmacyCareData,
  PharmacyCareSettings,
  ReadingType,
  RefillPlan,
  ReturnDocument,
  ServiceRecord,
} from '../types/pharmacyCare';
import type { Medicine } from '../types';
import { round2 } from './saleService';

export const DEFAULT_CARE_SETTINGS: PharmacyCareSettings = {
  pointsPerCurrency: 1,
  pointValue: 0.01,
  refillLeadDays: 3,
  whatsappCountryCode: '970',
};

export function emptyCareData(): PharmacyCareData {
  return {
    version: 1,
    patients: [],
    refills: [],
    loyaltyTxns: [],
    insurers: [],
    claims: [],
    deliveries: [],
    readings: [],
    services: [],
    returnDocs: [],
    settings: { ...DEFAULT_CARE_SETTINGS },
  };
}

function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function asNumber(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * تطبيع متساهل للعرض فقط (بيانات قديمة جزئية). لا يُستخدم للاستيراد:
 * الاستيراد يمر بـ validateCareData الصارم حتى لا يمسح ملف ناقص البيانات.
 */
export function normalizeCareData(raw: unknown): PharmacyCareData {
  const base = emptyCareData();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  const s = (r.settings && typeof r.settings === 'object' ? r.settings : {}) as Record<string, unknown>;
  return {
    version: 1,
    patients: asArray(r.patients),
    refills: asArray(r.refills),
    loyaltyTxns: asArray(r.loyaltyTxns),
    insurers: asArray(r.insurers),
    claims: asArray(r.claims),
    deliveries: asArray(r.deliveries),
    readings: asArray(r.readings),
    services: asArray(r.services),
    returnDocs: asArray(r.returnDocs),
    settings: {
      pointsPerCurrency: Math.max(0, asNumber(s.pointsPerCurrency, DEFAULT_CARE_SETTINGS.pointsPerCurrency)),
      pointValue: Math.max(0, asNumber(s.pointValue, DEFAULT_CARE_SETTINGS.pointValue)),
      refillLeadDays: Math.max(0, Math.floor(asNumber(s.refillLeadDays, DEFAULT_CARE_SETTINGS.refillLeadDays))),
      whatsappCountryCode:
        typeof s.whatsappCountryCode === 'string'
          ? s.whatsappCountryCode.replace(/\D/g, '')
          : DEFAULT_CARE_SETTINGS.whatsappCountryCode,
    },
  };
}

/* ---------- التواريخ (Asia/Jerusalem، بلا إزاحة يوم) ---------- */

export function isValidDateISO(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** تاريخ اليوم بتوقيت القدس مهما كان توقيت الجهاز */
export function jerusalemToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** إضافة أيام بحساب UTC على تاريخ تقويمي — لا تتأثر بتوقيت الجهاز/التوقيت الصيفي */
export function addDaysISO(dateStr: string, days: number): string {
  if (!isValidDateISO(dateStr) || !Number.isFinite(days)) return dateStr;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.floor(days)));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

export function nextRefillDue(lastDispensedAt: string, cycleDays: number): string {
  const cycle = Number.isFinite(cycleDays) ? Math.max(1, Math.floor(cycleDays)) : 30;
  return addDaysISO(lastDispensedAt, cycle);
}

export type RefillStatus = 'overdue' | 'due_soon' | 'ok' | 'inactive';

export function refillStatus(plan: RefillPlan, today: string, leadDays: number): RefillStatus {
  if (!plan.active) return 'inactive';
  if (!isValidDateISO(plan.nextDueAt) || !isValidDateISO(today)) return 'ok';
  if (plan.nextDueAt < today) return 'overdue';
  if (plan.nextDueAt <= addDaysISO(today, Math.max(0, Number.isFinite(leadDays) ? leadDays : 0))) return 'due_soon';
  return 'ok';
}

export function dueRefills(plans: RefillPlan[], today: string, leadDays: number): RefillPlan[] {
  return plans
    .filter(p => {
      const st = refillStatus(p, today, leadDays);
      return st === 'overdue' || st === 'due_soon';
    })
    .sort((a, b) => a.nextDueAt.localeCompare(b.nextDueAt));
}

export function markRefillDispensed(plan: RefillPlan, date: string): RefillPlan {
  return { ...plan, lastDispensedAt: date, nextDueAt: nextRefillDue(date, plan.cycleDays), active: true };
}

/* ---------- الولاء والنقاط ---------- */

export function loyaltyBalance(txns: LoyaltyTxn[], patientId: string): number {
  return txns
    .filter(t => t.patientId === patientId)
    .reduce((sum, t) => sum + (Number.isFinite(t.points) ? t.points : 0), 0);
}

export function pointsForAmount(amount: number, pointsPerCurrency: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  if (!Number.isFinite(pointsPerCurrency) || pointsPerCurrency <= 0) return 0;
  return Math.floor(amount * pointsPerCurrency);
}

export function pointsValue(points: number, pointValue: number): number {
  if (!Number.isFinite(points) || !Number.isFinite(pointValue)) return 0;
  return round2(Math.max(0, points) * Math.max(0, pointValue));
}

export function canRedeem(balance: number, points: number): boolean {
  return Number.isInteger(points) && points > 0 && Number.isFinite(balance) && points <= balance;
}

export type EarnResult = { ok: true; txn: Omit<LoyaltyTxn, 'id'> } | { ok: false; error: string };

/** كسب نقاط بمرجع فاتورة/عملية إلزامي، ويُرفض تكرار نفس المرجع لنفس المريض */
export function earnPointsTxn(
  txns: LoyaltyTxn[],
  patientId: string,
  amount: number,
  invoiceRef: string,
  pointsPerCurrency: number,
  date: string
): EarnResult {
  const ref = (invoiceRef || '').trim();
  if (!patientId) return { ok: false, error: 'اختر المريض أولاً' };
  if (!ref) return { ok: false, error: 'أدخل مرجع الفاتورة/العملية حتى لا تتكرر النقاط' };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: 'أدخل مبلغ شراء صحيحاً أكبر من صفر' };
  const points = pointsForAmount(amount, pointsPerCurrency);
  if (points <= 0) return { ok: false, error: 'المبلغ لا يمنح نقاطاً حسب الإعدادات الحالية' };
  const duplicate = txns.some(
    t => t.patientId === patientId && t.points > 0 && (t.invoiceRef || '').trim().toLowerCase() === ref.toLowerCase()
  );
  if (duplicate) return { ok: false, error: `سُجّلت نقاط لهذا المرجع (${ref}) من قبل — لم تُضف مرة ثانية` };
  return { ok: true, txn: { patientId, date, points, reason: 'كسب من شراء', amount: round2(amount), invoiceRef: ref } };
}

/* ---------- التأمين والمطالبات ---------- */

/** تقسيم دقيق: حصة المريض = الباقي بعد التقريب، فلا تضيع هللات ولا تزيد */
export function splitInsurance(
  total: number,
  coveragePercent: number
): { insurerShare: number; patientShare: number } {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(coveragePercent)) {
    return { insurerShare: 0, patientShare: 0 };
  }
  const safeTotal = round2(total);
  const pct = Math.min(100, Math.max(0, coveragePercent));
  const insurerShare = round2((safeTotal * pct) / 100);
  return { insurerShare, patientShare: round2(safeTotal - insurerShare) };
}

export type PaymentResult<T> = { ok: true; value: T } | { ok: false; error: string };

function checkPayment(amount: number, remaining: number): string | null {
  if (!Number.isFinite(amount) || amount <= 0) return 'أدخل مبلغ دفعة صحيحاً أكبر من صفر';
  if (round2(amount) > round2(remaining)) return `الدفعة أكبر من المتبقي (${round2(remaining)})`;
  return null;
}

/** دفعة جزئية حقيقية من شركة التأمين: تتراكم، والاكتمال وحده يجعلها «مدفوعة» */
export function applyClaimPayment(claim: InsuranceClaim, amount: number, date: string): PaymentResult<InsuranceClaim> {
  if (claim.status === 'draft' || claim.status === 'rejected') {
    return { ok: false, error: 'لا تُسجَّل دفعة على مطالبة مسودة/مرفوضة' };
  }
  const paid = Number.isFinite(claim.paidAmount) ? (claim.paidAmount as number) : 0;
  const err = checkPayment(amount, claim.insurerShare - paid);
  if (err) return { ok: false, error: err };
  const newPaid = round2(paid + amount);
  return {
    ok: true,
    value: {
      ...claim,
      paidAmount: newPaid,
      lastPaidAt: date,
      status: newPaid >= round2(claim.insurerShare) ? 'paid' : claim.status === 'paid' ? 'approved' : claim.status,
    },
  };
}

export interface ClaimSummary {
  totalClaims: number;
  outstanding: number;
  paidTotal: number;
  rejectedCount: number;
  draftCount: number;
}

export function claimSummary(claims: InsuranceClaim[]): ClaimSummary {
  let outstanding = 0;
  let paidTotal = 0;
  let rejectedCount = 0;
  let draftCount = 0;
  for (const c of claims) {
    const paid = Number.isFinite(c.paidAmount) ? (c.paidAmount as number) : c.status === 'paid' ? c.insurerShare || 0 : 0;
    if (c.status === 'submitted' || c.status === 'approved' || c.status === 'paid') {
      paidTotal += Math.min(paid, c.insurerShare || 0);
      outstanding += Math.max(0, (c.insurerShare || 0) - paid);
    } else if (c.status === 'rejected') rejectedCount++;
    else if (c.status === 'draft') draftCount++;
  }
  return { totalClaims: claims.length, outstanding: round2(outstanding), paidTotal: round2(paidTotal), rejectedCount, draftCount };
}

function csvCell(v: string | number | undefined): string {
  let s = String(v ?? '');
  // منع حقن صيغ جداول البيانات عند فتح CSV
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function claimsToCsv(claims: InsuranceClaim[]): string {
  const head = 'الرقم,التاريخ,المريض,شركة التأمين,مرجع الفاتورة,الإجمالي,حصة التأمين,حصة المريض,الحالة,رقم مطالبة الشركة,المدفوع,المتبقي';
  const rows = claims.map(c => {
    const paid = Number.isFinite(c.paidAmount) ? (c.paidAmount as number) : c.status === 'paid' ? c.insurerShare : 0;
    return [
      c.number, c.date, c.patientName, c.insurerName, c.invoiceRef || '',
      c.total, c.insurerShare, c.patientShare, c.status, c.claimNumber || '', paid,
      round2(Math.max(0, c.insurerShare - paid)),
    ].map(csvCell).join(',');
  });
  return [head, ...rows].join('\n');
}

/* ---------- التوصيل ---------- */

export function deliveryTotal(o: DeliveryOrder): number {
  return round2((Number.isFinite(o.amount) ? o.amount : 0) + (Number.isFinite(o.deliveryFee) ? o.deliveryFee : 0));
}

/** المحصّل: بيانات قديمة بلا paidAmount — المسلَّم كان يُعتبر محصّلاً كاملاً */
export function deliveryPaid(o: DeliveryOrder): number {
  if (Number.isFinite(o.paidAmount)) return Math.min(Math.max(0, o.paidAmount as number), deliveryTotal(o));
  return o.status === 'delivered' ? deliveryTotal(o) : 0;
}

export function applyDeliveryPayment(order: DeliveryOrder, amount: number, date: string): PaymentResult<DeliveryOrder> {
  if (order.status === 'cancelled') return { ok: false, error: 'طلب ملغي — لا تُسجَّل عليه دفعة' };
  const err = checkPayment(amount, deliveryTotal(order) - deliveryPaid(order));
  if (err) return { ok: false, error: err };
  return { ok: true, value: { ...order, paidAmount: round2(deliveryPaid(order) + amount), lastPaidAt: date } };
}

export interface DeliveryTotals {
  openCount: number;
  /** المتبقي تحصيله من الطلبات المفتوحة بعد الدفعات الجزئية */
  codExpected: number;
  deliveredCount: number;
  deliveredCollected: number;
  /** متبقي غير محصّل من طلبات سُلّمت */
  deliveredOutstanding: number;
}

export function deliveryTotals(orders: DeliveryOrder[]): DeliveryTotals {
  let openCount = 0, codExpected = 0, deliveredCount = 0, deliveredCollected = 0, deliveredOutstanding = 0;
  for (const o of orders) {
    const remaining = round2(deliveryTotal(o) - deliveryPaid(o));
    if (o.status === 'new' || o.status === 'preparing' || o.status === 'out') {
      openCount++;
      codExpected += remaining;
    } else if (o.status === 'delivered') {
      deliveredCount++;
      deliveredCollected += deliveryPaid(o);
      deliveredOutstanding += remaining;
    }
  }
  return {
    openCount,
    codExpected: round2(codExpected),
    deliveredCount,
    deliveredCollected: round2(deliveredCollected),
    deliveredOutstanding: round2(deliveredOutstanding),
  };
}

/* ---------- القياسات والخدمات ---------- */

export function validateReading(type: ReadingType, value: number, secondaryValue?: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return 'أدخل قيمة القياس';
  switch (type) {
    case 'blood_pressure':
      if (value < 40 || value > 300) return 'قيمة الضغط الانقباضي خارج نطاق الإدخال الممكن';
      if (secondaryValue === undefined || !Number.isFinite(secondaryValue)) return 'أدخل الضغط الانبساطي أيضاً';
      if (secondaryValue < 20 || secondaryValue > 200) return 'قيمة الضغط الانبساطي خارج نطاق الإدخال الممكن';
      if (secondaryValue >= value) return 'الانبساطي يجب أن يكون أقل من الانقباضي — تحقق من الإدخال';
      return null;
    case 'glucose':
      return value < 10 || value > 1000 ? 'قيمة السكر خارج نطاق الإدخال الممكن' : null;
    case 'weight':
      return value < 1 || value > 500 ? 'قيمة الوزن خارج نطاق الإدخال الممكن' : null;
    case 'temperature':
      return value < 25 || value > 45 ? 'قيمة الحرارة خارج نطاق الإدخال الممكن' : null;
    case 'oxygen':
      return value < 50 || value > 100 ? 'نسبة الأكسجين بين 50 و100' : null;
    default:
      return 'نوع قياس غير معروف';
  }
}

export const READING_UNITS: Record<ReadingType, string> = {
  blood_pressure: 'mmHg',
  glucose: 'mg/dL',
  weight: 'كغ',
  temperature: '°C',
  oxygen: '%',
};

export function upcomingServices(services: ServiceRecord[], today: string, withinDays: number): ServiceRecord[] {
  if (!isValidDateISO(today)) return [];
  const limit = addDaysISO(today, Math.max(0, Number.isFinite(withinDays) ? withinDays : 0));
  return services
    .filter(s => isValidDateISO(s.nextDueAt) && (s.nextDueAt as string) <= limit)
    .sort((a, b) => (a.nextDueAt || '').localeCompare(b.nextDueAt || ''));
}

/* ---------- مستندات الإرجاع/التبادل وملصقات الرفوف ---------- */

export function returnDocTotal(doc: Pick<ReturnDocument, 'lines'>): number {
  return round2(
    doc.lines.reduce((sum, l) => {
      const q = Number.isFinite(l.quantity) && l.quantity > 0 ? l.quantity : 0;
      const c = Number.isFinite(l.unitCost) && l.unitCost > 0 ? l.unitCost : 0;
      return sum + q * c;
    }, 0)
  );
}

export function nextDocNumber(prefix: string, existing: string[]): string {
  let max = 0;
  for (const n of existing) {
    const m = new RegExp(`^${prefix}-(\\d+)$`).exec((n || '').trim());
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `${prefix}-${String(max + 1).padStart(6, '0')}`;
}

export function returnDocToText(doc: ReturnDocument, pharmacyName: string): string {
  const lines = doc.lines.map(
    (l, i) =>
      `${i + 1}. ${l.medicineName}${l.batchNumber ? ` | تشغيلة: ${l.batchNumber}` : ''}${
        l.expiryDate ? ` | انتهاء: ${l.expiryDate}` : ''
      } | كمية: ${l.quantity} | تكلفة: ${l.unitCost} | سبب: ${l.reason}`
  );
  return [
    `${doc.kind === 'exchange' ? 'مستند تبادل أدوية' : 'مستند إرجاع أدوية'} ${doc.number}`,
    `من: ${pharmacyName || 'الصيدلية'} — إلى: ${doc.supplierName} — التاريخ: ${doc.date}`,
    ...lines,
    `الإجمالي بالتكلفة: ${returnDocTotal(doc)}`,
    doc.creditNoteNumber ? `رقم الإشعار الدائن: ${doc.creditNoteNumber}` : '',
  ].filter(Boolean).join('\n');
}

export interface ShelfLabel { medicineId: string; name: string; price: number; barcode: string; }

export function shelfLabels(medicines: Medicine[], copies: number): ShelfLabel[] {
  const n = Number.isFinite(copies) ? Math.min(50, Math.max(1, Math.floor(copies))) : 1;
  const out: ShelfLabel[] = [];
  for (const med of medicines) {
    for (let i = 0; i < n; i++) {
      out.push({ medicineId: med.id, name: med.tradeName, price: med.sellPrice, barcode: med.barcode || '' });
    }
  }
  return out;
}

/* ---------- واتساب ---------- */

export function normalizePhoneForWhatsApp(phone: string, countryCode: string): string {
  let digits = (phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  const cc = (countryCode || '').replace(/\D/g, '');
  if (digits.startsWith('0') && cc) digits = cc + digits.slice(1);
  return digits.length >= 9 && digits.length <= 15 ? digits : '';
}

export function refillReminderText(patientName: string, medicineNames: string[], pharmacyName: string): string {
  const list = medicineNames.filter(Boolean).join('، ');
  return `مرحباً ${patientName}، معك ${pharmacyName || 'الصيدلية'}. حان موعد إعادة صرف: ${list}. يسعدنا تجهيزها لك — أخبرنا إن أردت التوصيل.`;
}

export function whatsAppLink(phone: string, countryCode: string, text: string): string {
  const digits = normalizePhoneForWhatsApp(phone, countryCode);
  if (!digits) return '';
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

/* ---------- حذف/أرشفة بلا يتيمات ---------- */

export function patientLinkedCount(data: PharmacyCareData, patientId: string): number {
  return (
    data.refills.filter(r => r.patientId === patientId).length +
    data.loyaltyTxns.filter(t => t.patientId === patientId).length +
    data.claims.filter(c => c.patientId === patientId).length +
    data.deliveries.filter(o => o.patientId === patientId).length +
    data.readings.filter(r => r.patientId === patientId).length +
    data.services.filter(s => s.patientId === patientId).length
  );
}

/**
 * حذف مريض: إن وُجدت سجلات مرتبطة يُؤرشف (تبقى السجلات مرتبطة بمعرّفه
 * وتُوقف وصفاته) بدل حذف يترك يتيمات؛ الحذف الفعلي لمن لا سجلات له فقط.
 */
export function deleteOrArchivePatient(
  data: PharmacyCareData,
  patientId: string,
  today: string
): { data: PharmacyCareData; archived: boolean } {
  if (patientLinkedCount(data, patientId) === 0) {
    return { data: { ...data, patients: data.patients.filter(p => p.id !== patientId) }, archived: false };
  }
  return {
    archived: true,
    data: {
      ...data,
      patients: data.patients.map(p => (p.id === patientId ? { ...p, archivedAt: today } : p)),
      refills: data.refills.map(r => (r.patientId === patientId ? { ...r, active: false } : r)),
    },
  };
}

/** حذف شركة تأمين ممنوع إن ارتبطت بمرضى/مطالبات */
export function deleteInsurer(data: PharmacyCareData, insurerId: string): PaymentResult<PharmacyCareData> {
  const used =
    data.claims.some(c => c.insurerId === insurerId) || data.patients.some(p => p.insurerId === insurerId);
  if (used) return { ok: false, error: 'الشركة مرتبطة بمرضى/مطالبات — لا تُحذف حتى لا تنقطع السجلات' };
  return { ok: true, value: { ...data, insurers: data.insurers.filter(i => i.id !== insurerId) } };
}

export function activePatients(data: PharmacyCareData): PatientProfile[] {
  return data.patients.filter(p => !p.archivedAt);
}

/* ---------- تحقق صارم للاستيراد/الاستعادة/الحفظ ---------- */

export interface CareValidation {
  ok: boolean;
  errors: string[];
  data?: PharmacyCareData;
  counts?: Record<string, number>;
}

const COLLECTIONS = [
  'patients', 'refills', 'loyaltyTxns', 'insurers', 'claims',
  'deliveries', 'readings', 'services', 'returnDocs',
] as const;

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function reqStr(v: unknown): boolean { return typeof v === 'string' && v.trim().length > 0; }
function optStr(v: unknown): boolean { return v === undefined || typeof v === 'string'; }
function numIn(v: unknown, min: number, max = Infinity): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}
function optNumIn(v: unknown, min: number, max = Infinity): boolean {
  return v === undefined || numIn(v, min, max);
}

/**
 * تحقق كامل قبل الاستبدال: الإصدار، كل المجموعات موجودة، كل عنصر بحقول
 * وأنواع ومديات وتواريخ صحيحة، معرّفات فريدة، وروابط بمعرّفات موجودة.
 * {} أو ملف جزئي/خاطئ يُرفض كاملاً — لا مسح ولا استبدال جزئي.
 * الحقول الجديدة (invoiceRef/paidAmount/supplierId/archivedAt) اختيارية
 * لتوافق ملفات التصدير القديمة.
 */
export function validateCareData(raw: unknown): CareValidation {
  const errors: string[] = [];
  const bad = (msg: string) => { if (errors.length < 20) errors.push(msg); };
  if (!isObj(raw)) return { ok: false, errors: ['الملف ليس بيانات خدمات صيدلية صالحة'] };
  if (raw.version !== 1) bad('إصدار البيانات غير معروف (المطلوب version=1)');
  for (const key of COLLECTIONS) {
    if (!Array.isArray(raw[key])) bad(`مجموعة «${key}» مفقودة أو ليست قائمة — ملف ناقص لا يُستورد`);
  }
  if (!isObj(raw.settings)) bad('إعدادات الخدمات مفقودة');
  if (errors.length) return { ok: false, errors };

  const d = raw as unknown as PharmacyCareData;
  const s = d.settings;
  if (!numIn(s.pointsPerCurrency, 0) || !numIn(s.pointValue, 0)) bad('إعدادات النقاط غير صالحة');
  if (!Number.isInteger(s.refillLeadDays) || s.refillLeadDays < 0 || s.refillLeadDays > 365) bad('مهلة تنبيه الصرف غير صالحة');
  if (typeof s.whatsappCountryCode !== 'string' || !/^\d{0,4}$/.test(s.whatsappCountryCode)) bad('رمز دولة واتساب غير صالح');

  const ids = (items: { id?: unknown }[], label: string): Set<string> => {
    const seen = new Set<string>();
    items.forEach((it, i) => {
      if (!isObj(it) || !reqStr(it.id)) { bad(`${label} #${i + 1}: معرّف مفقود`); return; }
      if (seen.has(it.id as string)) bad(`${label}: معرّف مكرر (${it.id})`);
      seen.add(it.id as string);
    });
    return seen;
  };
  const patientIds = ids(d.patients, 'مريض');
  const insurerIds = ids(d.insurers, 'شركة تأمين');
  ids(d.refills, 'وصفة متكررة'); ids(d.loyaltyTxns, 'حركة نقاط'); ids(d.claims, 'مطالبة');
  ids(d.deliveries, 'طلب توصيل'); ids(d.readings, 'قياس'); ids(d.services, 'خدمة'); ids(d.returnDocs, 'مستند إرجاع');

  const docNumbers = (items: { number?: unknown }[], label: string) => {
    const seen = new Set<string>();
    items.forEach(it => {
      if (!reqStr(it.number)) { bad(`${label}: رقم مستند مفقود`); return; }
      if (seen.has(it.number as string)) bad(`${label}: رقم مكرر (${it.number})`);
      seen.add(it.number as string);
    });
  };
  docNumbers(d.claims, 'مطالبة'); docNumbers(d.deliveries, 'طلب توصيل'); docNumbers(d.returnDocs, 'مستند إرجاع');

  d.patients.forEach((p, i) => {
    if (!reqStr(p.name) || !isValidDateISO(p.createdAt)) bad(`مريض #${i + 1}: اسم/تاريخ إنشاء غير صالح`);
    if (!optStr(p.phone) || !optStr(p.address) || !optStr(p.notes) || !optStr(p.allergyNote) || !optStr(p.memberNumber)) bad(`مريض #${i + 1}: حقول نصية غير صالحة`);
    if (p.insurerId !== undefined && !insurerIds.has(p.insurerId)) bad(`مريض #${i + 1}: شركة تأمين مرتبطة غير موجودة`);
    if (p.archivedAt !== undefined && !isValidDateISO(p.archivedAt)) bad(`مريض #${i + 1}: تاريخ أرشفة غير صالح`);
  });
  d.refills.forEach((r, i) => {
    if (!patientIds.has(r.patientId)) bad(`وصفة #${i + 1}: مريض مرتبط غير موجود`);
    if (!reqStr(r.medicineName) || !numIn(r.quantity, 0.0001) || !Number.isInteger(r.cycleDays) || r.cycleDays < 1) bad(`وصفة #${i + 1}: دواء/كمية/دورة غير صالحة`);
    if (!isValidDateISO(r.lastDispensedAt) || !isValidDateISO(r.nextDueAt) || typeof r.active !== 'boolean') bad(`وصفة #${i + 1}: تواريخ/حالة غير صالحة`);
  });
  const earnRefs = new Set<string>();
  d.loyaltyTxns.forEach((t, i) => {
    if (!patientIds.has(t.patientId)) bad(`حركة نقاط #${i + 1}: مريض مرتبط غير موجود`);
    if (!Number.isInteger(t.points) || t.points === 0 || !isValidDateISO(t.date) || !reqStr(t.reason)) bad(`حركة نقاط #${i + 1}: نقاط/تاريخ غير صالحة`);
    if (!optNumIn(t.amount, 0.0001) || !optStr(t.invoiceRef)) bad(`حركة نقاط #${i + 1}: مبلغ/مرجع غير صالح`);
    if (t.points > 0 && t.invoiceRef) {
      const key = `${t.patientId}|${t.invoiceRef.trim().toLowerCase()}`;
      if (earnRefs.has(key)) bad(`حركة نقاط #${i + 1}: مرجع فاتورة مكرر لنفس المريض`);
      earnRefs.add(key);
    }
  });
  d.insurers.forEach((ins, i) => {
    if (!reqStr(ins.name) || !numIn(ins.coveragePercent, 0, 100)) bad(`شركة تأمين #${i + 1}: اسم/نسبة تغطية غير صالحة`);
  });
  d.claims.forEach((c, i) => {
    if (!insurerIds.has(c.insurerId)) bad(`مطالبة #${i + 1}: شركة تأمين مرتبطة غير موجودة`);
    if (c.patientId !== undefined && !patientIds.has(c.patientId)) bad(`مطالبة #${i + 1}: مريض مرتبط غير موجود`);
    if (!reqStr(c.patientName) || !reqStr(c.insurerName) || !isValidDateISO(c.date)) bad(`مطالبة #${i + 1}: أسماء/تاريخ غير صالحة`);
    if (!numIn(c.total, 0.0001) || !numIn(c.insurerShare, 0) || !numIn(c.patientShare, 0)) bad(`مطالبة #${i + 1}: مبالغ غير صالحة`);
    else if (Math.abs(round2(c.insurerShare + c.patientShare) - round2(c.total)) > 0.005) bad(`مطالبة #${i + 1}: حصتا التأمين والمريض لا تساويان الإجمالي`);
    if (!optNumIn(c.paidAmount, 0) || (typeof c.paidAmount === 'number' && c.paidAmount > c.insurerShare + 0.005)) bad(`مطالبة #${i + 1}: المدفوع يتجاوز حصة التأمين`);
    if (!['draft', 'submitted', 'approved', 'rejected', 'paid'].includes(c.status)) bad(`مطالبة #${i + 1}: حالة غير معروفة`);
    if (c.submittedAt !== undefined && !isValidDateISO(c.submittedAt)) bad(`مطالبة #${i + 1}: تاريخ تقديم غير صالح`);
    if (c.lastPaidAt !== undefined && !isValidDateISO(c.lastPaidAt)) bad(`مطالبة #${i + 1}: تاريخ دفعة غير صالح`);
  });
  d.deliveries.forEach((o, i) => {
    if (o.patientId !== undefined && !patientIds.has(o.patientId)) bad(`طلب توصيل #${i + 1}: مريض مرتبط غير موجود`);
    if (!reqStr(o.customerName) || !reqStr(o.address) || typeof o.itemsText !== 'string' || !isValidDateISO(o.date)) bad(`طلب توصيل #${i + 1}: اسم/عنوان/تاريخ غير صالح`);
    if (!numIn(o.amount, 0) || !numIn(o.deliveryFee, 0)) bad(`طلب توصيل #${i + 1}: قيمة/رسم غير صالح`);
    if (!optNumIn(o.paidAmount, 0) || (typeof o.paidAmount === 'number' && o.paidAmount > deliveryTotal(o) + 0.005)) bad(`طلب توصيل #${i + 1}: المحصّل يتجاوز الإجمالي`);
    if (!['new', 'preparing', 'out', 'delivered', 'cancelled'].includes(o.status)) bad(`طلب توصيل #${i + 1}: حالة غير معروفة`);
  });
  d.readings.forEach((r, i) => {
    if (r.patientId !== undefined && !patientIds.has(r.patientId)) bad(`قياس #${i + 1}: مريض مرتبط غير موجود`);
    if (!reqStr(r.patientName) || !isValidDateISO(r.date) || !reqStr(r.unit)) bad(`قياس #${i + 1}: اسم/تاريخ/وحدة غير صالحة`);
    const err = validateReading(r.type, r.value, r.secondaryValue);
    if (err) bad(`قياس #${i + 1}: ${err}`);
  });
  d.services.forEach((sv, i) => {
    if (sv.patientId !== undefined && !patientIds.has(sv.patientId)) bad(`خدمة #${i + 1}: مريض مرتبط غير موجود`);
    if (!reqStr(sv.patientName) || !reqStr(sv.title) || !isValidDateISO(sv.date) || !numIn(sv.fee, 0)) bad(`خدمة #${i + 1}: اسم/وصف/تاريخ/أجر غير صالح`);
    if (!['injection', 'vaccination', 'measurement', 'other'].includes(sv.kind)) bad(`خدمة #${i + 1}: نوع غير معروف`);
    if (sv.nextDueAt !== undefined && !isValidDateISO(sv.nextDueAt)) bad(`خدمة #${i + 1}: موعد جرعة تالية غير صالح`);
  });
  d.returnDocs.forEach((doc, i) => {
    if (!reqStr(doc.supplierName) || !isValidDateISO(doc.date)) bad(`مستند إرجاع #${i + 1}: شركة/تاريخ غير صالح`);
    if (!['return', 'exchange'].includes(doc.kind)) bad(`مستند إرجاع #${i + 1}: نوع غير معروف`);
    if (!['draft', 'sent', 'accepted', 'credited', 'rejected'].includes(doc.status)) bad(`مستند إرجاع #${i + 1}: حالة غير معروفة`);
    if (!Array.isArray(doc.lines) || doc.lines.length === 0) bad(`مستند إرجاع #${i + 1}: بلا أسطر`);
    else doc.lines.forEach((l, j) => {
      if (!reqStr(l.medicineName) || !numIn(l.quantity, 0.0001) || !numIn(l.unitCost, 0) || !reqStr(l.reason)) bad(`مستند إرجاع #${i + 1} سطر ${j + 1}: بيانات غير صالحة`);
      if (l.expiryDate !== undefined && !isValidDateISO(l.expiryDate)) bad(`مستند إرجاع #${i + 1} سطر ${j + 1}: تاريخ انتهاء غير صالح`);
    });
  });

  if (errors.length) return { ok: false, errors };
  const counts: Record<string, number> = {};
  for (const key of COLLECTIONS) counts[key] = (d[key] as unknown[]).length;
  return { ok: true, errors: [], data: d, counts };
}

/* ---------- الحفظ المحلي الصادق ---------- */

export interface CareStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): CareStorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function careStorageKey(instanceId?: string, storage: CareStorageLike | null = defaultStorage()): string {
  let id = instanceId;
  if (!id) {
    try {
      id = storage?.getItem('pharma_active_instance_id_v1') || 'default';
    } catch {
      id = 'default';
    }
  }
  return id === 'default' ? 'pharma_care_v1' : `pharma_care_v1_inst_${id}`;
}

export interface CareLoadResult {
  data: PharmacyCareData;
  status: 'empty' | 'ok' | 'corrupt';
  error?: string;
  /** مفتاح حُفظ فيه الأصل التالف للاسترداد — لا يُمحى عند الفتح */
  corruptBackupKey?: string;
}

export function loadCareDataResult(
  instanceId?: string,
  storage: CareStorageLike | null = defaultStorage()
): CareLoadResult {
  if (!storage) return { data: emptyCareData(), status: 'empty' };
  const key = careStorageKey(instanceId, storage);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { data: emptyCareData(), status: 'corrupt', error: 'تعذّرت قراءة بيانات الخدمات من التخزين المحلي' };
  }
  if (!raw) return { data: emptyCareData(), status: 'empty' };
  try {
    const parsed = JSON.parse(raw);
    const v = validateCareData(parsed);
    if (v.ok && v.data) return { data: v.data, status: 'ok' };
    throw new Error(v.errors[0] || 'بيانات غير صالحة');
  } catch (e) {
    // احتفظ بالأصل التالف كما هو للاسترداد، ولا تستبدله ببيانات فارغة
    let backupKey = `${key}_corrupt_backup`;
    try {
      let n = 1;
      while (true) {
        const existing = storage.getItem(backupKey);
        if (existing === null || existing === raw) break;
        n++;
        backupKey = `${key}_corrupt_backup_${n}`;
      }
      if (storage.getItem(backupKey) === null) storage.setItem(backupKey, raw);
    } catch {
      backupKey = '';
    }
    return {
      data: emptyCareData(),
      status: 'corrupt',
      error: `بيانات خدمات الصيدلية المحفوظة تالفة/غير صالحة (${e instanceof Error ? e.message : 'خطأ قراءة'}). لم تُمسح: الأصل محفوظ للاسترداد${backupKey ? ` في «${backupKey}»` : ''}. راجع المدير قبل إدخال بيانات جديدة.`,
      corruptBackupKey: backupKey || undefined,
    };
  }
}

export function loadCareData(instanceId?: string): PharmacyCareData {
  return loadCareDataResult(instanceId).data;
}

export type CareSaveResult = { ok: true } | { ok: false; error: string };

/** حفظ صادق: تحقق أولاً، وأي فشل (مساحة/وضع خاص) يُرجع خطأ لا نجاحاً كاذباً */
export function saveCareData(
  data: PharmacyCareData,
  instanceId?: string,
  storage: CareStorageLike | null = defaultStorage()
): CareSaveResult {
  const v = validateCareData(data);
  if (!v.ok) return { ok: false, error: `لم تُحفظ البيانات: ${v.errors[0]}` };
  if (!storage) return { ok: false, error: 'التخزين المحلي غير متاح — لم تُحفظ البيانات' };
  try {
    storage.setItem(careStorageKey(instanceId, storage), JSON.stringify(data));
    return { ok: true };
  } catch {
    return { ok: false, error: 'فشل حفظ بيانات الخدمات (مساحة ممتلئة أو وضع خاص) — التغيير لم يُحفظ، خذ نسخة احتياطية وحرّر مساحة' };
  }
}

/** نسخة احتياطية من الحالية قبل استبدالها باستيراد — تُكتب قبل أي استبدال */
export function backupCareBeforeImport(
  current: PharmacyCareData,
  instanceId?: string,
  storage: CareStorageLike | null = defaultStorage()
): CareSaveResult {
  if (!storage) return { ok: false, error: 'التخزين المحلي غير متاح لأخذ نسخة قبل الاستيراد' };
  try {
    storage.setItem(
      `${careStorageKey(instanceId, storage)}_pre_import_backup`,
      JSON.stringify({ savedAt: new Date().toISOString(), data: current })
    );
    return { ok: true };
  } catch {
    return { ok: false, error: 'تعذّر أخذ نسخة احتياطية قبل الاستيراد — أُلغي الاستيراد حمايةً للبيانات' };
  }
}

/** مسح فعلي لبيانات الخدمات ونسخها التالفة/قبل-الاستيراد (resetToDefault) */
export function clearCareData(
  instanceId?: string,
  storage: CareStorageLike | null = defaultStorage()
): CareSaveResult {
  if (!storage) return { ok: false, error: 'التخزين المحلي غير متاح' };
  const key = careStorageKey(instanceId, storage);
  try {
    storage.removeItem(key);
    storage.removeItem(`${key}_pre_import_backup`);
    storage.removeItem(`${key}_corrupt_backup`);
    for (let n = 2; n <= 20; n++) storage.removeItem(`${key}_corrupt_backup_${n}`);
    return { ok: true };
  } catch {
    return { ok: false, error: 'فشل مسح بيانات الخدمات من التخزين المحلي' };
  }
}
