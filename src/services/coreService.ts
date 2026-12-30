/**
 * منطق أساسي نقي قابل للاختبار:
 * - دفتر الحسابات: إعادة حساب balanceAfter والرصيد بعد تعديل/حذف/إدخال رجعي
 * - معادلة درج نقد الوردية الكاملة
 * - تحقق فاتورة الشراء ومنع التكرار
 * - الربح الصافي شاملاً الإتلاف ونقص الجرد، وتقارير بفترة
 * - تسوية مرتجع الزبون (نقد/دين/بطاقة)
 * - تجريد الأسرار من أي تصدير عادي
 */
import {
  AppSettings,
  Entity,
  Expense,
  FinancialTransaction,
  Medicine,
  PurchaseInvoice,
  SaleInvoice,
  Shift,
  ShiftCashBreakdown,
  StockMovement,
} from '../types';
import { isFiniteNonNegative, isValidDateString, localDateString, round2 } from './saleService';
import { lineCostOf, normalizeMedicine, receiveBatch, makeMovement } from './inventoryService';

/* ------------------------------------------------------------------ */
/* دفتر الحسابات                                                       */
/* ------------------------------------------------------------------ */

/**
 * اتجاه مرتجع `return` حسب الطرف:
 * - مرتجع لشركة/مورّد: مدين (debit) — ينقص ما علينا لها / يصير لنا رصيد عندها.
 * - مرتجع من زبون/صيدلية: دائن (credit) — ينقص دينه علينا... لنا عنده.
 * الحركات القديمة تحتفظ باتجاهها المسجّل؛ هذا للتوضيح والإدخال الجديد فقط.
 */
export function returnDirectionFor(entityType: Entity['type']): 'debit' | 'credit' {
  return entityType === 'company' || entityType === 'supplier' ? 'debit' : 'credit';
}

export const txEffect = (tx: Pick<FinancialTransaction, 'direction' | 'amount'>): number =>
  round2(tx.direction === 'debit' ? tx.amount : -tx.amount);

/**
 * يعيد حساب balanceAfter لكل حركات حساب واحد بالترتيب الزمني، والرصيد النهائي.
 * الرصيد الافتتاحي يُستنتج من البيانات نفسها (الرصيد الحالي ناقص مجموع آثار الحركات)
 * حتى لا تتغير أرصدة قديمة لها رصيد افتتاحي غير مسجّل كحركة.
 * الترتيب: بالتاريخ ثم بترتيب الإدخال الأصلي (المصفوفة الأحدث أولاً في التخزين).
 */
export function recalculateLedger(
  entity: Entity,
  transactions: FinancialTransaction[]
): { transactions: FinancialTransaction[]; balance: number } {
  const mine = transactions
    .map((tx, index) => ({ tx, index }))
    .filter(x => x.tx.entityId === entity.id)
    .sort((a, b) => a.tx.date.localeCompare(b.tx.date) || b.index - a.index);
  const totalEffect = round2(mine.reduce((s, x) => s + txEffect(x.tx), 0));
  let running = round2((Number.isFinite(entity.currentBalance) ? entity.currentBalance : 0) - totalEffect);
  const updatedById = new Map<string, FinancialTransaction>();
  for (const { tx } of mine) {
    running = round2(running + txEffect(tx));
    updatedById.set(tx.id, { ...tx, balanceAfter: running });
  }
  return {
    transactions: transactions.map(tx => updatedById.get(tx.id) || tx),
    balance: running,
  };
}

/** هل يجوز حذف حساب؟ لا إن كان له رصيد أو حركات — يُسوّى ويُقفل بدل الحذف */
export function entityDeletionBlocker(entity: Entity, transactions: FinancialTransaction[]): string | null {
  if (Number.isFinite(entity.currentBalance) && round2(entity.currentBalance) !== 0) {
    return `لا يمكن حذف حساب "${entity.name}" وله رصيد قائم (${round2(entity.currentBalance)}). سوِّ الرصيد أولاً.`;
  }
  if (transactions.some(t => t.entityId === entity.id)) {
    return `لا يمكن حذف حساب "${entity.name}" وله حركات مالية مسجلة، حتى لا ينكسر دفتر الحسابات. اتركه برصيد صفر.`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* درج نقد الوردية                                                     */
/* ------------------------------------------------------------------ */

/** النقد الذي دخل الدرج من فاتورة (يدعم الدفع المختلط والفواتير القديمة) */
export function saleCashAmount(sale: SaleInvoice): number {
  if (isFiniteNonNegative(sale.cashAmount)) return round2(Math.min(sale.cashAmount, sale.paidAmount || 0));
  return sale.paymentMethod === 'cash' ? round2(sale.paidAmount || 0) : 0;
}

/**
 * معادلة الدرج الكاملة لوردية:
 * افتتاح + مبيعات نقدية − مرتجعات نقدية − مصاريف نقدية
 * + تحصيل ديون نقداً − دفعات شركات نقداً ± حركات نقدية أخرى.
 * الحركات القديمة بلا cashEffect: payment_in تحصيل نقدي وpayment_out دفع نقدي
 * (كما كانت تُسجَّل يدوياً)، وبقية الأنواع بلا أثر درج ما لم يُسجَّل صراحة.
 * بيع بلا وردية لا يدخل أي درج (يظهر في salesWithoutShift للتنبيه فقط).
 */
export function shiftCashBreakdown(
  shift: Shift,
  data: { sales: SaleInvoice[]; expenses: Expense[]; transactions: FinancialTransaction[] }
): ShiftCashBreakdown & { salesWithoutShift: number } {
  const inShift = <T extends { shiftId?: string }>(x: T) => x.shiftId === shift.id;
  const cashSales = round2(data.sales.filter(inShift).reduce((s, x) => s + saleCashAmount(x), 0));
  const cashRefunds = round2(
    data.sales.reduce(
      (s, x) => s + (x.returns || []).filter(r => r.shiftId === shift.id).reduce((a, r) => a + (r.cashRefund || 0), 0),
      0
    )
  );
  const cashExpenses = round2(
    data.expenses
      .filter(e => inShift(e) && (e.paymentMethod || 'cash') === 'cash')
      .reduce((s, e) => s + (Number.isFinite(e.amount) ? e.amount : 0), 0)
  );
  let debtCollections = 0;
  let supplierPayments = 0;
  let otherCashIn = 0;
  let otherCashOut = 0;
  for (const tx of data.transactions.filter(inShift)) {
    const effect =
      tx.cashEffect !== undefined && Number.isFinite(tx.cashEffect)
        ? tx.cashEffect
        : tx.type === 'payment_in'
          ? tx.amount
          : tx.type === 'payment_out'
            ? -tx.amount
            : 0;
    if (effect > 0) {
      if (tx.type === 'payment_in') debtCollections += effect;
      else otherCashIn += effect;
    } else if (effect < 0) {
      if (tx.type === 'payment_out') supplierPayments += -effect;
      else otherCashOut += -effect;
    }
  }
  const openingCash = isFiniteNonNegative(shift.openingCash) ? round2(shift.openingCash) : 0;
  const expectedCash = round2(
    openingCash + cashSales - cashRefunds - cashExpenses + round2(debtCollections) - round2(supplierPayments) + round2(otherCashIn) - round2(otherCashOut)
  );
  const openedDay = (shift.openedAt || '').slice(0, 10);
  const salesWithoutShift = round2(
    data.sales
      .filter(x => !x.shiftId && openedDay && (x.date || '').slice(0, 10) >= openedDay && saleCashAmount(x) > 0)
      .reduce((s, x) => s + saleCashAmount(x), 0)
  );
  return {
    openingCash,
    cashSales,
    cashRefunds,
    cashExpenses,
    debtCollections: round2(debtCollections),
    supplierPayments: round2(supplierPayments),
    otherCashIn: round2(otherCashIn),
    otherCashOut: round2(otherCashOut),
    expectedCash,
    salesWithoutShift,
  };
}

export function validateShiftCash(openingOrCounted: number, label: string): string | null {
  if (!Number.isFinite(openingOrCounted)) return `${label} غير صالح (رقم غير منتهٍ).`;
  if (openingOrCounted < 0) return `${label} لا يمكن أن يكون سالباً.`;
  return null;
}

/* ------------------------------------------------------------------ */
/* تسوية مرتجع الزبون                                                  */
/* ------------------------------------------------------------------ */

/**
 * يوزّع قيمة مرتجع: أولاً تخفيض الدين المتبقي، ثم نقد من الدرج بقدر ما دُفع نقداً
 * فعلياً ولم يُسترد، والباقي إعادة غير نقدية (بطاقة/تحويل) لا تمس الدرج.
 */
export function settleCustomerReturn(
  invoice: SaleInvoice,
  refundAmount: number
): { debtReduction: number; cashRefund: number; otherRefund: number } {
  const refund = isFiniteNonNegative(refundAmount) ? round2(refundAmount) : 0;
  const debtReduction = round2(Math.min(refund, Math.max(0, invoice.remainingAmount || 0)));
  const cashPaidNet = round2(
    Math.max(0, saleCashAmount(invoice) - (invoice.returns || []).reduce((s, r) => s + (r.cashRefund || 0), 0))
  );
  const cashRefund = round2(Math.min(refund - debtReduction, cashPaidNet));
  return { debtReduction, cashRefund, otherRefund: round2(refund - debtReduction - cashRefund) };
}

/* ------------------------------------------------------------------ */
/* الشراء                                                              */
/* ------------------------------------------------------------------ */

export function validatePurchase(
  inv: PurchaseInvoice,
  ctx: { medicines: Medicine[]; entities: Entity[]; existing: PurchaseInvoice[] }
): string[] {
  const errors: string[] = [];
  if (!ctx.entities.some(e => e.id === inv.supplierId)) {
    errors.push(`الشركة/المورد "${inv.supplierName || inv.supplierId}" غير موجود في الحسابات: لم يُسجَّل الشراء.`);
  }
  if (ctx.existing.some(p => p.id === inv.id || p.number === inv.number)) {
    errors.push(`فاتورة الشراء ${inv.number} مسجلة أصلاً: منعاً للتكرار لم تُدخل مرة أخرى.`);
  }
  if (
    inv.supplierInvoiceNumber?.trim() &&
    ctx.existing.some(
      p => p.supplierId === inv.supplierId && (p.supplierInvoiceNumber || '').trim() === inv.supplierInvoiceNumber!.trim()
    )
  ) {
    errors.push(`فاتورة المورد رقم ${inv.supplierInvoiceNumber} مسجلة أصلاً لهذه الشركة: منعاً لإدخالها مرتين.`);
  }
  if (!isValidDateString(inv.date)) errors.push('تاريخ فاتورة الشراء غير حقيقي.');
  if (inv.dueDate && !isValidDateString(inv.dueDate)) errors.push('تاريخ استحقاق فاتورة الشراء غير حقيقي.');
  for (const [label, v] of [
    ['إجمالي الشراء', inv.total],
    ['المدفوع', inv.paidAmount],
    ['المتبقي', inv.remainingAmount],
    ['خصم الشراء %', inv.discountPercent],
  ] as [string, number][]) {
    if (!isFiniteNonNegative(v)) errors.push(`${label} غير صالح (رقم غير منتهٍ أو سالب).`);
  }
  if (isFiniteNonNegative(inv.discountPercent) && inv.discountPercent > 100) errors.push('خصم الشراء أكبر من 100%.');
  if (!inv.lines.length) errors.push('فاتورة الشراء بلا أصناف.');
  inv.lines.forEach((line, i) => {
    const label = `سطر الشراء ${i + 1} (${line.medicineName || '؟'})`;
    if (!ctx.medicines.some(m => m.id === line.medicineId)) {
      errors.push(`${label}: الصنف غير موجود في المخزون: لم يُدخل بصمت، أضف الصنف أولاً.`);
    }
    if (!Number.isInteger(line.quantity) || line.quantity < 0) errors.push(`${label}: كمية غير صالحة.`);
    if (!Number.isInteger(line.bonusQuantity || 0) || (line.bonusQuantity || 0) < 0) errors.push(`${label}: كمية بونص غير صالحة.`);
    if ((line.quantity || 0) + (line.bonusQuantity || 0) <= 0) errors.push(`${label}: الكمية والبونص صفر.`);
    if (!isFiniteNonNegative(line.unitCost)) errors.push(`${label}: تكلفة العبوة غير صالحة.`);
    if (!isValidDateString(line.expiryDate)) errors.push(`${label}: تاريخ انتهاء غير حقيقي (${line.expiryDate || 'فارغ'}).`);
    else if (line.expiryDate < localDateString()) errors.push(`${label}: تاريخ الانتهاء في الماضي (${line.expiryDate})، لا يُدخل منتهياً للمخزون.`);
  });
  return errors;
}

/** تطبيق شراء ذرّياً على المخزون: أي خطأ = لا إدخال جزئي */
export function applyPurchaseToMedicines(
  medicines: Medicine[],
  inv: PurchaseInvoice
): { ok: boolean; errors: string[]; medicines: Medicine[]; movements: StockMovement[] } {
  const errors: string[] = [];
  let working = medicines.map(normalizeMedicine);
  const movements: StockMovement[] = [];
  const net = inv.subtotal > 0 ? inv.total / inv.subtotal : 1;
  for (const line of inv.lines) {
    const idx = working.findIndex(m => m.id === line.medicineId);
    if (idx < 0) {
      errors.push(`الصنف "${line.medicineName}" غير موجود في المخزون.`);
      continue;
    }
    const totalPacks = line.quantity + (line.bonusQuantity || 0);
    const effectiveCost = totalPacks > 0 ? round2((line.lineTotal * net) / totalPacks) : 0;
    try {
      const before = working[idx];
      working[idx] = receiveBatch(before, {
        batchNumber: line.batchNumber,
        expiryDate: line.expiryDate,
        quantity: totalPacks,
        unitCost: effectiveCost,
        receivedAt: inv.date,
        supplierId: inv.supplierId,
      });
      movements.push(makeMovement({ med: before, type: 'purchase', packsDelta: line.quantity, batchNumber: line.batchNumber, reference: inv.number, note: `شراء من ${inv.supplierName}`, actor: inv.recordedBy, costValue: round2(line.quantity * effectiveCost) }));
      if (line.bonusQuantity > 0) {
        movements.push(makeMovement({ med: before, type: 'bonus', packsDelta: line.bonusQuantity, batchNumber: line.batchNumber, reference: inv.number, note: 'بونص', actor: inv.recordedBy }));
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.message : `تعذّر إدخال "${line.medicineName}".`);
    }
  }
  if (errors.length) return { ok: false, errors, medicines, movements: [] };
  return { ok: true, errors: [], medicines: working, movements };
}

/* ------------------------------------------------------------------ */
/* الربح والتقارير بفترة                                               */
/* ------------------------------------------------------------------ */

export interface ProfitReport {
  revenue: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  /** خسارة إتلاف (تكلفة) */
  writeOffLoss: number;
  /** نقص جرد صافٍ بالتكلفة (موجب = خسارة، سالب = زيادة جرد) */
  stocktakeLoss: number;
  netProfit: number;
  returnsAmount: number;
}

const inPeriod = (date: string | undefined, from?: string, to?: string): boolean => {
  const d = (date || '').slice(0, 10);
  if (!isValidDateString(d)) return !from && !to;
  if (from && d < from) return false;
  if (to && d > to) return false;
  return true;
};

/**
 * ربح صافٍ بفترة اختيارية: إيراد صافي بعد المرتجعات والضريبة، تكلفة بضاعة
 * بعد عكس تكلفة المرتجعات، مصاريف، إتلاف، ونقص جرد (من costValue الحركات؛
 * الحركات القديمة بلا costValue لا تُخمَّن قيمتها).
 */
export function profitReport(
  data: { sales: SaleInvoice[]; expenses: Expense[]; medicines: Medicine[]; movements: StockMovement[] },
  period: { from?: string; to?: string } = {}
): ProfitReport {
  const sales = data.sales.filter(s => inPeriod(s.date, period.from, period.to));
  let revenue = 0;
  let cogs = 0;
  let returnsAmount = 0;
  for (const s of sales) {
    revenue += (s.finalAmount || 0) - (s.tax || 0);
    for (const item of s.items) cogs += lineCostOf(item, data.medicines.find(m => m.id === item.medicineId));
  }
  // المرتجعات تُحسب في فترة حدوثها، لا فترة الفاتورة الأصلية
  for (const s of data.sales) {
    for (const r of s.returns || []) {
      if (!inPeriod(r.date, period.from, period.to)) continue;
      const taxShare = s.finalAmount > 0 ? (s.tax || 0) / s.finalAmount : 0;
      revenue -= r.totalAmount * (1 - taxShare);
      returnsAmount += r.totalAmount;
      cogs -= r.items.reduce((sum, l) => sum + (l.cost || 0), 0);
    }
  }
  const expenses = data.expenses
    .filter(e => inPeriod(e.date, period.from, period.to))
    .reduce((sum, e) => sum + (Number.isFinite(e.amount) ? e.amount : 0), 0);
  let writeOffLoss = 0;
  let stocktakeLoss = 0;
  for (const mv of data.movements) {
    if (!inPeriod(mv.date, period.from, period.to) || mv.costValue === undefined || !Number.isFinite(mv.costValue)) continue;
    if (mv.type === 'write_off') writeOffLoss += Math.abs(mv.costValue);
    else if (mv.type === 'stocktake') stocktakeLoss += mv.costValue; // موجب نقص، سالب زيادة
  }
  revenue = round2(revenue);
  cogs = round2(cogs);
  const grossProfit = round2(revenue - cogs);
  return {
    revenue,
    cogs,
    grossProfit,
    expenses: round2(expenses),
    writeOffLoss: round2(writeOffLoss),
    stocktakeLoss: round2(stocktakeLoss),
    netProfit: round2(grossProfit - expenses - writeOffLoss - stocktakeLoss),
    returnsAmount: round2(returnsAmount),
  };
}

/* ------------------------------------------------------------------ */
/* تجريد الأسرار من التصدير                                            */
/* ------------------------------------------------------------------ */

const SECRET_SETTING_KEYS = [
  'pincode',
  'superAdminPin',
  'pincodeHash',
  'pincodeSalt',
  'adminPasswordHash',
  'adminPasswordSalt',
  'superAdminPinHash',
  'superAdminPinSalt',
] as const;

/** إعدادات بلا أي سر/تجزئة — لأي نسخة عادية أو حزمة نسخة تُسلَّم لغير صاحبها */
export function stripSettingsSecrets(settings: AppSettings): AppSettings {
  const clean: AppSettings = { ...settings };
  for (const k of SECRET_SETTING_KEYS) delete clean[k];
  return clean;
}

export function hasSettingsSecrets(settings: Partial<AppSettings> | undefined): boolean {
  if (!settings) return false;
  return SECRET_SETTING_KEYS.some(k => typeof settings[k] === 'string' && (settings[k] as string).length > 0);
}
