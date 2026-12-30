/**
 * منطق «خدمات الصيدلية» — دوال نقية قابلة للاختبار + حفظ محلي مستقل.
 *
 * التخزين: مفتاح localStorage مستقل لكل نسخة صيدلية
 * (`pharma_care_v1` أو `pharma_care_v1_inst_<id>`) حتى لا نمسّ بنية
 * البيانات الحالية ولا نتعارض مع أعمال المزامنة/النسخ الجارية.
 * البيانات القديمة لا تعرف هذا المفتاح أصلاً، فالترحيل = البدء فارغاً
 * مع إعدادات افتراضية، وأي JSON ناقص/تالف يُطبَّع بأمان (normalizeCareData).
 * يعمل دون إنترنت بالكامل. ملاحظة: لا يدخل بعد في النسخة الاحتياطية
 * المشفّرة العامة — الشاشة توفّر تصدير/استيراد JSON خاصاً بهذه البيانات.
 *
 * حدود طبية: لا تنبيهات تداخل دوائي ولا تفسير قياسات ولا معلومات طبية؛
 * التسجيل والحساب والمتابعة فقط، حتى تتوفر قاعدة بيانات مرخّصة.
 */
import type {
  DeliveryOrder,
  HealthReading,
  InsuranceClaim,
  LoyaltyTxn,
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

/** تطبيع أي بيانات محفوظة/مستوردة: حقول ناقصة تُستكمل، ولا يُرمى خطأ أبداً */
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

/* ---------- التواريخ وإعادة الصرف ---------- */

export function addDaysISO(dateStr: string, days: number): string {
  const d = new Date(`${(dateStr || '').slice(0, 10)}T00:00:00`);
  if (isNaN(d.getTime())) return dateStr;
  d.setDate(d.getDate() + Math.floor(days || 0));
  return d.toISOString().slice(0, 10);
}

export function nextRefillDue(lastDispensedAt: string, cycleDays: number): string {
  return addDaysISO(lastDispensedAt, Math.max(1, Math.floor(cycleDays || 30)));
}

export type RefillStatus = 'overdue' | 'due_soon' | 'ok' | 'inactive';

export function refillStatus(plan: RefillPlan, today: string, leadDays: number): RefillStatus {
  if (!plan.active) return 'inactive';
  if (plan.nextDueAt < today) return 'overdue';
  if (plan.nextDueAt <= addDaysISO(today, Math.max(0, leadDays))) return 'due_soon';
  return 'ok';
}

/** الوصفات المستحقة الآن أو خلال مهلة التنبيه، الأقدم استحقاقاً أولاً */
export function dueRefills(plans: RefillPlan[], today: string, leadDays: number): RefillPlan[] {
  return plans
    .filter(p => {
      const st = refillStatus(p, today, leadDays);
      return st === 'overdue' || st === 'due_soon';
    })
    .sort((a, b) => a.nextDueAt.localeCompare(b.nextDueAt));
}

/** تسجيل صرف جديد: يحرّك موعد الاستحقاق التالي دورة كاملة */
export function markRefillDispensed(plan: RefillPlan, date: string): RefillPlan {
  return {
    ...plan,
    lastDispensedAt: date,
    nextDueAt: nextRefillDue(date, plan.cycleDays),
    active: true,
  };
}

/* ---------- الولاء والنقاط ---------- */

export function loyaltyBalance(txns: LoyaltyTxn[], patientId: string): number {
  return txns.filter(t => t.patientId === patientId).reduce((sum, t) => sum + (t.points || 0), 0);
}

export function pointsForAmount(amount: number, pointsPerCurrency: number): number {
  if (!Number.isFinite(amount) || amount <= 0 || pointsPerCurrency <= 0) return 0;
  return Math.floor(amount * pointsPerCurrency);
}

export function pointsValue(points: number, pointValue: number): number {
  return round2(Math.max(0, points) * Math.max(0, pointValue));
}

/** هل يمكن استبدال هذا العدد من النقاط؟ لا يتجاوز الرصيد ولا يكون صفراً/سالباً */
export function canRedeem(balance: number, points: number): boolean {
  return Number.isFinite(points) && points > 0 && points <= balance;
}

/* ---------- التأمين والمطالبات ---------- */

/** تقسيم الفاتورة بين شركة التأمين والمريض حسب نسبة التغطية */
export function splitInsurance(
  total: number,
  coveragePercent: number
): { insurerShare: number; patientShare: number } {
  const safeTotal = Math.max(0, round2(total || 0));
  const pct = Math.min(100, Math.max(0, coveragePercent || 0));
  const insurerShare = round2((safeTotal * pct) / 100);
  return { insurerShare, patientShare: round2(safeTotal - insurerShare) };
}

export interface ClaimSummary {
  totalClaims: number;
  /** مستحق على شركات التأمين ولم يُدفع بعد (مقدَّمة + معتمدة، بعد خصم المدفوع جزئياً) */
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
    if (c.status === 'submitted' || c.status === 'approved') {
      outstanding += Math.max(0, (c.insurerShare || 0) - (c.paidAmount || 0));
    } else if (c.status === 'paid') {
      paidTotal += c.paidAmount ?? c.insurerShare ?? 0;
    } else if (c.status === 'rejected') {
      rejectedCount++;
    } else if (c.status === 'draft') {
      draftCount++;
    }
  }
  return {
    totalClaims: claims.length,
    outstanding: round2(outstanding),
    paidTotal: round2(paidTotal),
    rejectedCount,
    draftCount,
  };
}

function csvCell(v: string | number | undefined): string {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** تصدير المطالبات CSV لتقديمها/أرشفتها خارج البرنامج */
export function claimsToCsv(claims: InsuranceClaim[]): string {
  const head = 'الرقم,التاريخ,المريض,شركة التأمين,مرجع الفاتورة,الإجمالي,حصة التأمين,حصة المريض,الحالة,رقم مطالبة الشركة,المدفوع';
  const rows = claims.map(c =>
    [
      c.number, c.date, c.patientName, c.insurerName, c.invoiceRef || '',
      c.total, c.insurerShare, c.patientShare, c.status, c.claimNumber || '', c.paidAmount ?? '',
    ].map(csvCell).join(',')
  );
  return [head, ...rows].join('\n');
}

/* ---------- التوصيل ---------- */

export interface DeliveryTotals {
  openCount: number;
  /** نقد متوقع تحصيله عند التسليم من الطلبات المفتوحة (قيمة + رسم توصيل) */
  codExpected: number;
  deliveredCount: number;
  deliveredCollected: number;
}

export function deliveryTotals(orders: DeliveryOrder[]): DeliveryTotals {
  let openCount = 0;
  let codExpected = 0;
  let deliveredCount = 0;
  let deliveredCollected = 0;
  for (const o of orders) {
    const total = (o.amount || 0) + (o.deliveryFee || 0);
    if (o.status === 'new' || o.status === 'preparing' || o.status === 'out') {
      openCount++;
      codExpected += total;
    } else if (o.status === 'delivered') {
      deliveredCount++;
      deliveredCollected += total;
    }
  }
  return {
    openCount,
    codExpected: round2(codExpected),
    deliveredCount,
    deliveredCollected: round2(deliveredCollected),
  };
}

/* ---------- القياسات والخدمات ---------- */

/**
 * فحص سلامة إدخال فقط (أرقام مستحيلة فيزيائياً = خطأ كتابة غالباً).
 * ليس تفسيراً طبياً ولا يقول إن القياس طبيعي/غير طبيعي.
 */
export function validateReading(
  type: ReadingType,
  value: number,
  secondaryValue?: number
): string | null {
  if (!Number.isFinite(value) || value <= 0) return 'أدخل قيمة القياس';
  switch (type) {
    case 'blood_pressure':
      if (value < 40 || value > 300) return 'قيمة الضغط الانقباضي خارج نطاق الإدخال الممكن';
      if (secondaryValue === undefined || !Number.isFinite(secondaryValue)) {
        return 'أدخل الضغط الانبساطي أيضاً';
      }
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
      return null;
  }
}

export const READING_UNITS: Record<ReadingType, string> = {
  blood_pressure: 'mmHg',
  glucose: 'mg/dL',
  weight: 'كغ',
  temperature: '°C',
  oxygen: '%',
};

/** خدمات/جرعات قادمة خلال عدد أيام (تطعيمات وحقن مجدولة) */
export function upcomingServices(
  services: ServiceRecord[],
  today: string,
  withinDays: number
): ServiceRecord[] {
  const limit = addDaysISO(today, Math.max(0, withinDays));
  return services
    .filter(s => s.nextDueAt && s.nextDueAt <= limit)
    .sort((a, b) => (a.nextDueAt || '').localeCompare(b.nextDueAt || ''));
}

/* ---------- مستندات الإرجاع/التبادل وملصقات الرفوف ---------- */

export function returnDocTotal(doc: Pick<ReturnDocument, 'lines'>): number {
  return round2(doc.lines.reduce((sum, l) => sum + (l.quantity || 0) * (l.unitCost || 0), 0));
}

/** رقم تسلسلي تالٍ مثل CLM-000007 اعتماداً على الأرقام الموجودة */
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
  ]
    .filter(Boolean)
    .join('\n');
}

export interface ShelfLabel {
  medicineId: string;
  name: string;
  price: number;
  barcode: string;
}

/** توسيع الأصناف المختارة إلى ملصقات بعدد النسخ المطلوب لكل صنف */
export function shelfLabels(medicines: Medicine[], copies: number): ShelfLabel[] {
  const n = Math.min(50, Math.max(1, Math.floor(copies || 1)));
  const out: ShelfLabel[] = [];
  for (const med of medicines) {
    for (let i = 0; i < n; i++) {
      out.push({
        medicineId: med.id,
        name: med.tradeName,
        price: med.sellPrice,
        barcode: med.barcode || '',
      });
    }
  }
  return out;
}

/* ---------- واتساب ---------- */

/**
 * تجهيز رقم لروابط wa.me: أرقام فقط، إزالة 00 الدولية،
 * واستبدال الصفر المحلي الأول برمز الدولة إن أُعطي.
 * يُرجع '' إن لم يكن الرقم صالحاً كفاية.
 */
export function normalizePhoneForWhatsApp(phone: string, countryCode: string): string {
  let digits = (phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  const cc = (countryCode || '').replace(/\D/g, '');
  if (digits.startsWith('0') && cc) digits = cc + digits.slice(1);
  return digits.length >= 9 && digits.length <= 15 ? digits : '';
}

export function refillReminderText(
  patientName: string,
  medicineNames: string[],
  pharmacyName: string
): string {
  const list = medicineNames.filter(Boolean).join('، ');
  return `مرحباً ${patientName}، معك ${pharmacyName || 'الصيدلية'}. حان موعد إعادة صرف: ${list}. يسعدنا تجهيزها لك — أخبرنا إن أردت التوصيل.`;
}

export function whatsAppLink(phone: string, countryCode: string, text: string): string {
  const digits = normalizePhoneForWhatsApp(phone, countryCode);
  if (!digits) return '';
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

/* ---------- الحفظ المحلي ---------- */

export function careStorageKey(instanceId?: string): string {
  let id = instanceId;
  if (!id) {
    try {
      id =
        typeof window !== 'undefined'
          ? window.localStorage.getItem('pharma_active_instance_id_v1') || 'default'
          : 'default';
    } catch {
      id = 'default';
    }
  }
  return id === 'default' ? 'pharma_care_v1' : `pharma_care_v1_inst_${id}`;
}

export function loadCareData(instanceId?: string): PharmacyCareData {
  try {
    if (typeof window === 'undefined') return emptyCareData();
    const raw = window.localStorage.getItem(careStorageKey(instanceId));
    if (!raw) return emptyCareData();
    return normalizeCareData(JSON.parse(raw));
  } catch {
    return emptyCareData();
  }
}

export function saveCareData(data: PharmacyCareData, instanceId?: string): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(careStorageKey(instanceId), JSON.stringify(data));
  } catch {
    // مساحة ممتلئة/وضع خاص: لا نُسقط الواجهة، البيانات تبقى في الذاكرة لهذه الجلسة
  }
}
