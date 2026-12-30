/**
 * اختبارات وحدة «خدمات الصيدلية» (pharmacyCareService) بنفس نمط unitTests:
 * تُستدعى من runAllTests مع دالة assert نفسها.
 */
import {
  addDaysISO,
  canRedeem,
  claimSummary,
  claimsToCsv,
  deliveryTotals,
  dueRefills,
  emptyCareData,
  loyaltyBalance,
  markRefillDispensed,
  nextDocNumber,
  nextRefillDue,
  normalizeCareData,
  normalizePhoneForWhatsApp,
  pointsForAmount,
  pointsValue,
  refillStatus,
  returnDocTotal,
  shelfLabels,
  splitInsurance,
  upcomingServices,
  validateReading,
  whatsAppLink,
} from '../services/pharmacyCareService';
import type { InsuranceClaim, RefillPlan } from '../types/pharmacyCare';
import type { Medicine } from '../types';

export function runPharmacyCareTests(assert: (condition: boolean, testName: string) => void): void {
  const plan = (over: Partial<RefillPlan>): RefillPlan => ({
    id: 'r1',
    patientId: 'p1',
    medicineName: 'دواء مزمن',
    quantity: 1,
    cycleDays: 30,
    lastDispensedAt: '2026-12-01',
    nextDueAt: '2026-12-31',
    active: true,
    ...over,
  });

  // إعادة الصرف
  assert(addDaysISO('2026-12-30', 3) === '2027-01-02', 'إضافة أيام تعبر نهاية السنة');
  assert(nextRefillDue('2026-12-01', 30) === '2026-12-31', 'موعد إعادة الصرف = آخر صرف + الدورة');
  assert(nextRefillDue('2026-12-01', 0) === '2026-12-02', 'دورة صفر تُقيَّد بيوم واحد على الأقل');
  assert(refillStatus(plan({ nextDueAt: '2026-12-29' }), '2026-12-30', 3) === 'overdue', 'وصفة متأخرة عن موعدها');
  assert(refillStatus(plan({ nextDueAt: '2027-01-02' }), '2026-12-30', 3) === 'due_soon', 'وصفة تستحق ضمن مهلة التنبيه');
  assert(refillStatus(plan({ nextDueAt: '2027-01-10' }), '2026-12-30', 3) === 'ok', 'وصفة بعيدة الاستحقاق');
  assert(refillStatus(plan({ active: false, nextDueAt: '2026-01-01' }), '2026-12-30', 3) === 'inactive', 'وصفة موقوفة لا تُنبّه');
  const due = dueRefills(
    [plan({ id: 'a', nextDueAt: '2027-01-02' }), plan({ id: 'b', nextDueAt: '2026-12-20' }), plan({ id: 'c', nextDueAt: '2027-02-01' })],
    '2026-12-30',
    3
  );
  assert(due.length === 2 && due[0].id === 'b', 'المستحقة مرتبة الأقدم أولاً وتستبعد البعيدة');
  const dispensed = markRefillDispensed(plan({ active: false }), '2026-12-30');
  assert(dispensed.nextDueAt === '2027-01-29' && dispensed.active, 'الصرف يحرّك الاستحقاق دورة ويعيد التفعيل');

  // الولاء
  const txns = [
    { id: '1', patientId: 'p1', date: '2026-12-01', points: 100, reason: 'شراء' },
    { id: '2', patientId: 'p1', date: '2026-12-02', points: -30, reason: 'استبدال' },
    { id: '3', patientId: 'p2', date: '2026-12-02', points: 50, reason: 'شراء' },
  ];
  assert(loyaltyBalance(txns, 'p1') === 70, 'رصيد النقاط = كسب - استبدال للمريض نفسه فقط');
  assert(pointsForAmount(49.9, 1) === 49 && pointsForAmount(-5, 1) === 0, 'نقاط الشراء تُقرَّب لأسفل وترفض السالب');
  assert(pointsValue(70, 0.01) === 0.7, 'قيمة النقاط بالعملة');
  assert(canRedeem(70, 70) && !canRedeem(70, 71) && !canRedeem(70, 0), 'الاستبدال لا يتجاوز الرصيد ولا يكون صفراً');

  // التأمين والمطالبات
  const split = splitInsurance(100, 80);
  assert(split.insurerShare === 80 && split.patientShare === 20, 'تقسيم 80/20 بين التأمين والمريض');
  const splitOdd = splitInsurance(33.33, 70);
  assert(Math.abs(splitOdd.insurerShare + splitOdd.patientShare - 33.33) < 0.001, 'التقسيم لا يضيّع هللات عند التقريب');
  assert(splitInsurance(100, 150).insurerShare === 100 && splitInsurance(-10, 80).insurerShare === 0, 'نسبة التغطية تُقيَّد 0-100 والسالب صفر');
  const claim = (over: Partial<InsuranceClaim>): InsuranceClaim => ({
    id: 'c', number: 'CLM-000001', patientName: 'مريض', insurerId: 'i', insurerName: 'شركة',
    date: '2026-12-01', total: 100, insurerShare: 80, patientShare: 20, status: 'draft', ...over,
  });
  const sum = claimSummary([
    claim({ status: 'submitted' }),
    claim({ status: 'approved', paidAmount: 30 }),
    claim({ status: 'paid' }),
    claim({ status: 'rejected' }),
    claim({ status: 'draft' }),
  ]);
  assert(sum.outstanding === 130 && sum.paidTotal === 80 && sum.rejectedCount === 1 && sum.draftCount === 1,
    'ملخص المطالبات: مستحق (80 + 50) ومدفوع ومرفوض ومسودة');
  assert(claimsToCsv([claim({ patientName: 'أ,ب' })]).includes('"أ,ب"'), 'CSV يهرب الفواصل داخل الأسماء');

  // التوصيل
  const totals = deliveryTotals([
    { id: '1', number: 'DLV-1', customerName: 'أ', address: 'x', itemsText: '', amount: 50, deliveryFee: 5, status: 'out', date: '2026-12-30' },
    { id: '2', number: 'DLV-2', customerName: 'ب', address: 'y', itemsText: '', amount: 20, deliveryFee: 0, status: 'delivered', date: '2026-12-30' },
    { id: '3', number: 'DLV-3', customerName: 'ج', address: 'z', itemsText: '', amount: 99, deliveryFee: 9, status: 'cancelled', date: '2026-12-30' },
  ]);
  assert(totals.openCount === 1 && totals.codExpected === 55 && totals.deliveredCollected === 20,
    'التوصيل: نقد متوقع من المفتوح فقط والملغي مستبعد');

  // القياسات (سلامة إدخال فقط)
  assert(validateReading('blood_pressure', 120, 80) === null, 'ضغط 120/80 إدخال سليم');
  assert(validateReading('blood_pressure', 80, 120) !== null, 'انبساطي أكبر من انقباضي = خطأ إدخال');
  assert(validateReading('blood_pressure', 120) !== null, 'ضغط بلا انبساطي يُرفض');
  assert(validateReading('glucose', 5) !== null && validateReading('weight', 70) === null, 'نطاقات إدخال السكر والوزن');
  assert(validateReading('oxygen', 101) !== null && validateReading('temperature', 60) !== null, 'أكسجين وحرارة مستحيلان يُرفضان');

  // خدمات قادمة ومستندات وملصقات
  const upcoming = upcomingServices(
    [
      { id: '1', patientName: 'أ', kind: 'vaccination', title: 'لقاح', fee: 0, date: '2026-12-01', nextDueAt: '2027-01-05' },
      { id: '2', patientName: 'ب', kind: 'injection', title: 'حقنة', fee: 0, date: '2026-12-01' },
      { id: '3', patientName: 'ج', kind: 'vaccination', title: 'لقاح', fee: 0, date: '2026-12-01', nextDueAt: '2027-03-01' },
    ],
    '2026-12-30',
    14
  );
  assert(upcoming.length === 1 && upcoming[0].id === '1', 'الجرعات القادمة خلال أسبوعين فقط');
  assert(
    returnDocTotal({ lines: [{ medicineName: 'أ', quantity: 3, unitCost: 10.5, reason: 'تالف' }, { medicineName: 'ب', quantity: 2, unitCost: 4, reason: 'انتهاء' }] }) === 39.5,
    'إجمالي مستند الإرجاع بالتكلفة'
  );
  assert(nextDocNumber('CLM', ['CLM-000003', 'CLM-000010', 'xxx']) === 'CLM-000011', 'الترقيم التسلسلي يكمل من الأعلى');
  assert(nextDocNumber('RET', []) === 'RET-000001', 'أول مستند يبدأ من 1');
  const med = { id: 'm1', tradeName: 'دواء', sellPrice: 12, barcode: '123' } as Medicine;
  assert(shelfLabels([med], 3).length === 3 && shelfLabels([med], 999).length === 50, 'ملصقات الرفوف بعدد النسخ مع سقف أمان');

  // واتساب
  assert(normalizePhoneForWhatsApp('0500000000', '970') === '970500000000', 'رقم محلي يبدأ بصفر + رمز دولة');
  assert(normalizePhoneForWhatsApp('00970500000000', '970') === '970500000000', 'إزالة 00 الدولية');
  assert(normalizePhoneForWhatsApp('123', '970') === '', 'رقم قصير جداً يُرفض');
  assert(whatsAppLink('0500000000', '970', 'مرحباً').startsWith('https://wa.me/970500000000?text='), 'رابط واتساب جاهز');

  // التطبيع/الترحيل الآمن
  const empty = normalizeCareData(null);
  assert(empty.patients.length === 0 && empty.settings.refillLeadDays === 3, 'بيانات غائبة = بداية فارغة بإعدادات افتراضية');
  const partial = normalizeCareData({ patients: [{ id: 'p', name: 'أ', createdAt: '2026-01-01' }], settings: { pointValue: 'x' } });
  assert(partial.patients.length === 1 && partial.claims.length === 0 && partial.settings.pointValue === 0.01,
    'بيانات ناقصة/تالفة جزئياً تُستكمل دون كسر');
  assert(emptyCareData().version === 1, 'إصدار بنية بيانات الخدمات = 1');
}
