/**
 * اختبارات وحدة «خدمات الصيدلية» (pharmacyCareService) بنفس نمط unitTests:
 * تُستدعى من runAllTests مع دالة assert نفسها.
 */
import {
  addDaysISO,
  applyClaimPayment,
  applyDeliveryPayment,
  backupCareBeforeImport,
  clearCareData,
  deleteInsurer,
  deleteOrArchivePatient,
  earnPointsTxn,
  isValidDateISO,
  jerusalemToday,
  loadCareDataResult,
  saveCareData,
  validateCareData,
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
import type { InsuranceClaim, PharmacyCareData, RefillPlan } from '../types/pharmacyCare';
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
  assert(sum.outstanding === 130 && sum.paidTotal === 110 && sum.rejectedCount === 1 && sum.draftCount === 1,
    'ملخص المطالبات: مستحق (80 + 50) ومدفوع (30 جزئي + 80 كامل) ومرفوض ومسودة');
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

  /* ---------- إصلاحات تدقيق #5 ---------- */
  // تواريخ القدس بلا إزاحة: 22:30 UTC شتاءً = 00:30 اليوم التالي في القدس
  assert(jerusalemToday(new Date('2026-12-30T22:30:00Z')) === '2026-12-31', 'اليوم بتوقيت القدس لا UTC');
  assert(jerusalemToday(new Date('2026-12-30T10:00:00Z')) === '2026-12-30', 'منتصف النهار بالقدس نفس اليوم');
  assert(addDaysISO('2026-03-27', 1) === '2026-03-28' && addDaysISO('2026-10-25', 1) === '2026-10-26', 'إضافة أيام عبر التوقيت الصيفي بلا إزاحة');
  assert(isValidDateISO('2026-02-29') === false && isValidDateISO('2028-02-29') === true && !isValidDateISO('2026-13-01'), 'تواريخ تقويمية صارمة');

  // بيانات صالحة كاملة للاختبارات التالية
  const validData = (): PharmacyCareData => ({
    ...emptyCareData(),
    patients: [{ id: 'p1', name: 'مريض تجريبي', createdAt: '2026-12-01' }],
    insurers: [{ id: 'i1', name: 'تأمين تجريبي', coveragePercent: 80 }],
  });
  assert(validateCareData(validData()).ok, 'بيانات كاملة صالحة تُقبل');
  assert(!validateCareData({}).ok, 'استيراد {} يُرفض ولا يفرّغ البيانات');
  assert(!validateCareData({ version: 1, patients: [] }).ok, 'ملف جزئي يُرفض كاملاً');
  assert(!validateCareData(null).ok && !validateCareData('x').ok && !validateCareData([]).ok, 'ملف خاطئ النوع يُرفض');
  const badItem = validData(); (badItem.patients as unknown[]).push({ id: 'p2' });
  assert(!validateCareData(badItem).ok, 'عنصر ناقص الحقول يُرفض');
  const orphan = validData();
  orphan.refills.push({ id: 'r9', patientId: 'ghost', medicineName: 'x', quantity: 1, cycleDays: 30, lastDispensedAt: '2026-12-01', nextDueAt: '2026-12-31', active: true });
  assert(!validateCareData(orphan).ok, 'رابط لمريض غير موجود (يتيم) يُرفض');
  const dupId = validData(); dupId.patients.push({ id: 'p1', name: 'مكرر', createdAt: '2026-12-01' });
  assert(!validateCareData(dupId).ok, 'معرّف مكرر يُرفض');
  const badMoney = validData();
  badMoney.claims.push({ id: 'c9', number: 'CLM-9', patientId: 'p1', patientName: 'م', insurerId: 'i1', insurerName: 'ت', date: '2026-12-01', total: 100, insurerShare: 80, patientShare: 10, status: 'draft' });
  assert(!validateCareData(badMoney).ok, 'حصص لا تساوي الإجمالي تُرفض');
  const nanData = validData(); nanData.settings.pointValue = NaN;
  assert(!validateCareData(nanData).ok, 'NaN في الإعدادات يُرفض');
  const negData = validData(); negData.deliveries.push({ id: 'd9', number: 'DLV-9', customerName: 'ز', address: 'ع', itemsText: '', amount: -5, deliveryFee: 0, status: 'new', date: '2026-12-01' });
  assert(!validateCareData(negData).ok, 'مبلغ سالب يُرفض');

  // تخزين: تلف لا يُمحى، فشل حفظ صادق، نسخة قبل الاستيراد، مسح فعلي
  const mem = () => {
    const m = new Map<string, string>();
    return {
      m,
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, val: string) => { m.set(k, val); },
      removeItem: (k: string) => { m.delete(k); },
    };
  };
  const st1 = mem(); st1.setItem('pharma_care_v1', '{corrupt');
  const corrupt = loadCareDataResult('default', st1);
  assert(corrupt.status === 'corrupt' && st1.getItem('pharma_care_v1') === '{corrupt', 'التلف لا يُمحى عند الفتح');
  assert(!!corrupt.corruptBackupKey && st1.getItem(corrupt.corruptBackupKey) === '{corrupt', 'الأصل التالف محفوظ للاسترداد');
  const st2 = mem(); st2.setItem('pharma_care_v1', '{}');
  assert(loadCareDataResult('default', st2).status === 'corrupt' && st2.getItem('pharma_care_v1') === '{}', '{} محفوظ يُعامل كتلف لا كبيانات فارغة');
  const st3 = mem();
  assert(saveCareData(validData(), 'default', st3).ok && loadCareDataResult('default', st3).status === 'ok', 'حفظ صالح ثم قراءة صالحة');
  const full = { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} };
  assert(!saveCareData(validData(), 'default', full).ok, 'فشل الحفظ يُرجع خطأ لا نجاحاً كاذباً');
  assert(!saveCareData({} as PharmacyCareData, 'default', mem()).ok, 'حفظ بيانات غير صالحة يُرفض');
  const st4 = mem();
  assert(backupCareBeforeImport(validData(), 'default', st4).ok && !!st4.getItem('pharma_care_v1_pre_import_backup'), 'نسخة قبل الاستيراد تُكتب');
  saveCareData(validData(), 'default', st4);
  assert(clearCareData('default', st4).ok && st4.getItem('pharma_care_v1') === null && st4.getItem('pharma_care_v1_pre_import_backup') === null, 'المسح العام يمسح بيانات الخدمات فعلياً');

  // دفع جزئي حقيقي: تأمين وتوصيل
  const claim2 = claim({ status: 'submitted', paidAmount: 0 });
  const pay1 = applyClaimPayment(claim2, 30, '2026-12-30');
  assert(pay1.ok && pay1.value.paidAmount === 30 && pay1.value.status === 'submitted', 'دفعة تأمين جزئية تتراكم ولا تُكمل المطالبة');
  const pay2 = pay1.ok ? applyClaimPayment(pay1.value, 50, '2026-12-31') : pay1;
  assert(pay2.ok && pay2.value.status === 'paid' && pay2.value.paidAmount === 80, 'اكتمال الدفع وحده يجعلها مدفوعة');
  assert(!applyClaimPayment(claim2, 81, '2026-12-30').ok, 'دفعة أكبر من حصة التأمين تُرفض');
  assert(!applyClaimPayment(claim2, NaN, '2026-12-30').ok && !applyClaimPayment(claim2, -1, '2026-12-30').ok, 'دفعة NaN/سالبة تُرفض');
  assert(!applyClaimPayment(claim({ status: 'draft' }), 10, '2026-12-30').ok, 'لا دفعة على مسودة');
  const partialSum = claimSummary([claim({ status: 'submitted', paidAmount: 30 })]);
  assert(partialSum.paidTotal === 30 && partialSum.outstanding === 50, 'الملخص يحسب الدفع الجزئي مدفوعاً ومتبقياً');
  const order = { id: 'o1', number: 'DLV-1', customerName: 'ز', address: 'ع', itemsText: '', amount: 50, deliveryFee: 5, status: 'delivered' as const, date: '2026-12-30', paidAmount: 20 };
  const dPay = applyDeliveryPayment(order, 35, '2026-12-30');
  assert(dPay.ok && dPay.value.paidAmount === 55, 'تحصيل توصيل جزئي يتراكم حتى الإجمالي');
  assert(!applyDeliveryPayment(order, 36, '2026-12-30').ok, 'تحصيل أكبر من المتبقي يُرفض');
  const dTotals = deliveryTotals([order, { ...order, id: 'o2', status: 'out' as const, paidAmount: 55 }]);
  assert(dTotals.deliveredCollected === 20 && dTotals.deliveredOutstanding === 35 && dTotals.codExpected === 0, 'مجاميع التوصيل بعد الدفع الجزئي');

  // نقاط بمرجع ومنع التكرار
  const earn1 = earnPointsTxn([], 'p1', 100, 'INV-1', 1, '2026-12-30');
  assert(earn1.ok && earn1.txn.points === 100 && earn1.txn.invoiceRef === 'INV-1', 'كسب نقاط بمرجع فاتورة');
  assert(earn1.ok && !earnPointsTxn([{ id: 'x', ...earn1.txn }], 'p1', 100, 'inv-1', 1, '2026-12-30').ok, 'نفس مرجع الفاتورة لا يكسب مرتين');
  assert(!earnPointsTxn([], 'p1', 100, '  ', 1, '2026-12-30').ok, 'كسب بلا مرجع يُرفض');
  assert(!earnPointsTxn([], 'p1', NaN, 'INV-2', 1, '2026-12-30').ok && !earnPointsTxn([], 'p1', -5, 'INV-2', 1, '2026-12-30').ok, 'كسب بمبلغ NaN/سالب يُرفض');
  assert(splitInsurance(NaN, 80).insurerShare === 0 && splitInsurance(100, NaN).patientShare === 0, 'تقسيم NaN لا ينتج مبالغ وهمية');
  assert(!canRedeem(70, 10.5), 'استبدال كسري يُرفض');

  // حذف/أرشفة بلا يتيمات وحذف شركة مرتبطة
  const withRefill = validData();
  withRefill.refills.push({ id: 'r1', patientId: 'p1', medicineName: 'x', quantity: 1, cycleDays: 30, lastDispensedAt: '2026-12-01', nextDueAt: '2026-12-31', active: true });
  const archived = deleteOrArchivePatient(withRefill, 'p1', '2026-12-30');
  assert(archived.archived && archived.data.patients[0].archivedAt === '2026-12-30' && !archived.data.refills[0].active, 'مريض بسجلات يُؤرشف وتُوقف وصفاته');
  const deleted = deleteOrArchivePatient(validData(), 'p1', '2026-12-30');
  assert(!deleted.archived && deleted.data.patients.length === 0, 'مريض بلا سجلات يُحذف فعلياً');
  const withClaim = validData();
  withClaim.claims.push({ id: 'c1', number: 'CLM-1', patientId: 'p1', patientName: 'م', insurerId: 'i1', insurerName: 'ت', date: '2026-12-01', total: 100, insurerShare: 80, patientShare: 20, status: 'draft' });
  assert(!deleteInsurer(withClaim, 'i1').ok, 'شركة مرتبطة بمطالبة لا تُحذف');
  assert(deleteInsurer(validData(), 'i1').ok, 'شركة غير مرتبطة تُحذف');
  assert(claimsToCsv([claim({ patientName: '=SUM(A1)' })]).includes("'=SUM"), 'CSV يمنع حقن الصيغ');
}
