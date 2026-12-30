/**
 * منطق البيع الأساسي (دوال نقية قابلة للاختبار)
 * - تقريب مالي دقيق لخانتين عشريتين
 * - حساب الإجماليات والضريبة والخصم
 * - التحقق من صحة عملية البيع قبل حفظها
 * - ترقيم فواتير تسلسلي
 */
import { Entity, InvoiceItem, Medicine, SaleInvoice } from '../types';

/** تقريب إلى خانتين عشريتين بدون أخطاء الفاصلة العائمة (1.005 -> 1.01) */
export function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(n) + Number.EPSILON) * 100)) / 100;
}

export const PHARMACY_TIME_ZONE = 'Asia/Jerusalem';

/** تاريخ اليوم المحلي (Asia/Jerusalem) بصيغة YYYY-MM-DD، لا بتوقيت UTC المزاح */
export function localDateString(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PHARMACY_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** تاريخ ووقت محليان بصيغة "YYYY-MM-DD HH:mm" للفواتير والحركات */
export function localDateTimeString(date: Date = new Date()): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: PHARMACY_TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
  return `${localDateString(date)} ${time}`;
}

/** تحقق حقيقي من تاريخ YYYY-MM-DD (يرفض 2027-99-99 و2027-02-30) */
export function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.slice(0, 10));
  if (!m || value.length !== 10) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** رقم منتهٍ غير سالب (يرفض NaN وInfinity والسالب) */
export function isFiniteNonNegative(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

export interface SaleTotals {
  subtotal: number;
  discount: number;
  tax: number;
  finalAmount: number;
}

/**
 * subtotal: مجموع الأصناف
 * discount: يُقيَّد بين 0 وقيمة المجموع الفرعي
 * tax: تُحسب بعد الخصم
 */
export function computeTotals(
  items: Pick<InvoiceItem, 'quantity' | 'unitPrice'>[],
  discountInput: number,
  taxRate: number
): SaleTotals {
  const safeItems = items.filter(i => Number.isFinite(i.quantity) && Number.isFinite(i.unitPrice));
  const subtotal = round2(safeItems.reduce((s, i) => s + round2(Math.max(0, i.quantity) * Math.max(0, i.unitPrice)), 0));
  const discount = Math.min(subtotal, Math.max(0, round2(Number.isFinite(discountInput) ? discountInput : 0)));
  const taxable = round2(subtotal - discount);
  const safeTaxRate = Number.isFinite(taxRate) ? Math.min(100, Math.max(0, taxRate)) : 0;
  const tax = round2((taxable * safeTaxRate) / 100);
  const finalAmount = round2(taxable + tax);
  return { subtotal, discount, tax, finalAmount };
}

/** هل انتهت صلاحية الدواء في تاريخ معيّن؟ (يُعتبر صالحاً حتى نهاية يوم الانتهاء) */
export function isExpired(expiryDate: string | undefined, today: Date = new Date()): boolean {
  // تاريخ تالف/غير حقيقي = معزول كالمنتهي: لا يُصرف أبداً كأنه صالح
  if (!expiryDate || !isValidDateString(expiryDate.slice(0, 10))) return true;
  return expiryDate.slice(0, 10) < localDateString(today);
}

/** هل تاريخ الانتهاء تالف الصيغة/القيمة (يحتاج تصحيحاً يدوياً)؟ */
export function hasInvalidExpiry(expiryDate: string | undefined): boolean {
  return !expiryDate || !isValidDateString(expiryDate.slice(0, 10));
}

/** أقصى كمية يمكن بيعها من دواء في هذه اللحظة */
export function sellableQuantity(med: Medicine, today: Date = new Date()): number {
  if (isExpired(med.expiryDate, today)) return 0;
  return Math.max(0, Math.floor(med.stockQuantity || 0));
}

export interface ValidateSaleParams {
  items: InvoiceItem[];
  medicines: Medicine[];
  totals: SaleTotals;
  discountInput: number;
  paid: number;
  entity?: Entity | null;
  today?: Date;
}

/** يعيد قائمة بالأخطاء (فارغة = العملية سليمة) */
export function validateSale(p: ValidateSaleParams): string[] {
  const errors: string[] = [];
  const today = p.today || new Date();

  if (!p.items.length) errors.push('السلة فارغة.');

  for (const item of p.items) {
    const med = p.medicines.find(m => m.id === item.medicineId);
    if (!med) {
      errors.push(`الصنف "${item.medicineName}" غير موجود في المخزون.`);
      continue;
    }
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      errors.push(`كمية "${med.tradeName}" غير صالحة.`);
      continue;
    }
    if (isExpired(med.expiryDate, today)) {
      errors.push(`الصنف "${med.tradeName}" منتهي الصلاحية (${med.expiryDate}) ولا يمكن بيعه.`);
      continue;
    }
    if (item.quantity > Math.max(0, med.stockQuantity)) {
      errors.push(
        `الكمية المطلوبة من "${med.tradeName}" (${item.quantity}) أكبر من المتوفر (${Math.max(0, med.stockQuantity)}).`
      );
    }
    if (!isFiniteNonNegative(item.unitPrice)) errors.push(`سعر "${med.tradeName}" غير صالح.`);
  }

  if (!isFiniteNonNegative(p.discountInput)) errors.push('الخصم غير صالح (رقم غير منتهٍ أو سالب).');
  if (p.discountInput > p.totals.subtotal + 0.0001) {
    errors.push('الخصم أكبر من مجموع الفاتورة.');
  }
  if (!isFiniteNonNegative(p.paid)) errors.push('المبلغ المدفوع غير صالح.');
  if (!isFiniteNonNegative(p.totals.finalAmount) || !isFiniteNonNegative(p.totals.subtotal)) errors.push('إجماليات الفاتورة غير صالحة.');

  const applied = Math.min(Math.max(0, p.paid), p.totals.finalAmount);
  const remaining = round2(p.totals.finalAmount - applied);

  if (remaining > 0) {
    if (!p.entity) {
      errors.push('يوجد مبلغ متبقٍ (دين): اختر صيدلية أو عميلاً محدداً لتسجيله على حسابه، أو ادفع المبلغ كاملاً.');
    } else if (p.entity.creditLimit > 0 && round2(p.entity.currentBalance + remaining) > p.entity.creditLimit) {
      errors.push(
        `البيع الآجل يتجاوز الحد الائتماني لـ "${p.entity.name}" (${p.entity.creditLimit}).`
      );
    }
  }

  return errors;
}

/** المبلغ المطبَّق على الفاتورة، والمتبقي، والباقي المُرجَع للزبون */
export function settlePayment(finalAmount: number, paid: number) {
  const safeFinal = isFiniteNonNegative(finalAmount) ? round2(finalAmount) : 0;
  const safePaid = isFiniteNonNegative(paid) ? round2(paid) : 0;
  finalAmount = safeFinal;
  const applied = Math.min(safePaid, finalAmount);
  return {
    paidAmount: round2(applied),
    remainingAmount: round2(finalAmount - applied),
    change: round2(Math.max(0, safePaid - finalAmount)),
  };
}

/** رقم الفاتورة التالي: INV-000001، يستمر بعد أعلى رقم موجود */
export function nextInvoiceNumber(sales: Pick<SaleInvoice, 'invoiceNumber'>[]): string {
  let max = 0;
  for (const s of sales) {
    const m = /^INV-(\d+)$/.exec(s.invoiceNumber || '');
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `INV-${String(max + 1).padStart(6, '0')}`;
}

/** معرّف فريد لا يتكرر حتى لو أُنشئ أكثر من سجل في نفس الميلي ثانية */
export function uid(prefix: string): string {
  const rnd =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}-${Date.now().toString(36)}-${rnd}`;
}
