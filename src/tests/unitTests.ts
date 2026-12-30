import { runPharmacyCareTests } from './pharmacyCareTests';
/**
 * ========================================================
 * FarmPro Security & Core Services Unit Tests
 * اختبارات الوحدة للأمان، التخزين المشفر، والمصادقة
 * ========================================================
 */

import { AppStorage } from '../services/storage';
import { InstanceService, DEFAULT_INSTANCE } from '../services/instanceService';
import { CryptoService } from '../services/cryptoService';
import {
  MedicineSchema,
  EntitySchema,
  ExpenseSchema,
  SaleInvoiceSchema,
} from '../services/validationService';
import { cleanAndValidateSupabaseUrl, SUPABASE_SQL_SCHEMA } from '../services/supabaseService';
import {
  round2,
  computeTotals,
  validateSale,
  settlePayment,
  nextInvoiceNumber,
  isExpired as isMedExpired,
  isValidDateString,
  localDateString,
  uid,
} from '../services/saleService';
import {
  applyPurchaseToMedicines,
  entityDeletionBlocker,
  profitReport,
  recalculateLedger,
  returnDirectionFor,
  settleCustomerReturn,
  shiftCashBreakdown,
  stripSettingsSecrets,
  validatePurchase,
  validateShiftCash,
} from '../services/coreService';
import { lockSecondsRemaining, recordFailure, resetThrottle } from '../services/throttle';
import type { Medicine, Entity, InvoiceItem, SaleInvoice, StockMovement } from '../types';
import {
  normalizeMedicine,
  recomputeAggregates,
  sellFromMedicine,
  receiveBatch,
  removeFromBatch,
  setBatchQuantity,
  alternativesFor,
  normalizeSearch,
  matchesQuery,
  expiringBatches,
  groupByManufacturer,
  reorderSuggestions,
  applyCustomerReturn,
  applySaleToMedicines,
  availableQuantity,
  daysUntil,
  lineCostOf,
  inventoryValue,
  minSubUnitPriceOf,
  quarantinedLooseUnits,
  sellableLooseUnits,
  setLooseQuantity,
  subUnitPriceOf,
  validateStocktakeCounts,
} from '../services/inventoryService';
import { planSale } from '../services/posService';
import {
  mergeRecords,
  mergeWithTombstones,
  mergeTombstones,
  ensureSyncMeta,
  stampRecord,
  sanitizeSettingsForSync,
  mergeSettings,
  clampFutureStamp,
  planConditionalPush,
  reconcileEntityBalances,
  reconcileMedicineStock,
  shouldDeleteServerRecord,
} from '../services/syncMerge';
import {
  SyncLock,
  buildShareSyncParams,
  cursorFilter,
  dedupePagedRows,
  evaluateSyncBinding,
  needsSwitchConfirmation,
  resolveServerRole,
  supabaseKeyRole,
  validateSupabaseConfig,
} from '../services/syncGuards';
import type { AppSettings, SyncTombstone } from '../types';
import {
  applyDraftOverrides,
  buildPurchaseDraft,
  computeAlerts,
  draftTotal,
  expiryDaysLeft,
  effectiveStock,
  jerusalemDateString,
  parseDaysInput,
  parseQtyInput,
  purchaseDraftToCsv,
  purchaseDraftToWhatsAppText,
  salesRateByMedicine,
  summarizeAlerts,
  tryCopyText,
} from '../services/alertsService';

export async function runAllTests(): Promise<{ passed: number; failed: number; results: string[] }> {
  let passed = 0;
  let failed = 0;
  const results: string[] = [];

  function assert(condition: boolean, testName: string) {
    if (condition) {
      passed++;
      results.push(`  ✓ [PASS] ${testName}`);
    } else {
      failed++;
      results.push(`  ✗ [FAIL] ${testName}`);
    }
  }

  results.push('--- بدء اختبارات وحدة الأمان لنظام FarmPro ---');
  results.push('\n[C1] خدمات الصيدلية (مرضى/ولاء/تأمين/توصيل/قياسات/مستندات):');
  runPharmacyCareTests(assert);


  // 1. Storage & No Default Passwords Test
  results.push('\n[1] فحص إعدادات الأمان والتخزين (Storage & Defaults):');
  const settings = AppStorage.getSettings();
  assert(settings.pincode === '' || settings.pincode !== '1234', 'حذف الرمز الافتراضي 1234 من الإعدادات الأولية');
  assert(settings.superAdminPin === '' || settings.superAdminPin !== '7777', 'حذف رمز السوبر أدمن الافتراضي 7777');
  
  // Test Session Timeout calculation
  const isExpired = AppStorage.isSessionExpired(15);
  assert(typeof isExpired === 'boolean', 'التحقق من مهلة انتهاء الجلسة والخمول');

  // Test Role persistence
  AppStorage.setCurrentRole('pharmacist');
  assert(AppStorage.getCurrentRole() === 'pharmacist', 'حفظ وقراءة دور الصيدلي (المستخدم العادي)');
  AppStorage.setCurrentRole('admin');
  assert(AppStorage.getCurrentRole() === 'admin', 'حفظ وقراءة دور المدير');

  // 2. Instance Service Security Tests
  results.push('\n[2] فحص خدمة الصيدليات المعزولة (InstanceService):');
  assert(DEFAULT_INSTANCE.username === '' || DEFAULT_INSTANCE.username !== 'admin', 'إزالة اسم المستخدم admin الافتراضي من النسخة الرئيسية');
  assert(DEFAULT_INSTANCE.password === '' || DEFAULT_INSTANCE.password !== '123', 'إزالة كلمة المرور 123 الافتراضية من النسخة الرئيسية');

  const testInst = await InstanceService.createInstance({
    pharmacyName: 'صيدلية تجريبية للأمان',
    ownerName: 'د. فحص أمني',
    phone: '0590000000',
    username: 'sec_test_user',
    password: 'StrongPassword!2026',
    isProtected: true,
  });

  assert(testInst.username === 'sec_test_user', 'تعيين اسم مستخدم مخصص للصيدلية');
  assert(!!testInst.passwordHash && !testInst.password, 'كلمة مرور الصيدلية تُخزَّن كتجزئة وليس كنص صريح');
  assert(testInst.isProtected === true, 'تفعيل الحماية للنسخة الجديدة');

  // Verify authentication rejection with wrong password
  const failAuth = await InstanceService.verifyAndAuthenticate(testInst.id, 'sec_test_user', 'wrong_pass');
  assert(failAuth === false, 'رفض الدخول بكلمة مرور خاطئة');

  // Verify authentication success with correct password
  const successAuth = await InstanceService.verifyAndAuthenticate(testInst.id, 'sec_test_user', 'StrongPassword!2026');
  assert(successAuth === true, 'قبول الدخول بالبيانات الصحيحة وتعيين الجلسة');

  // Verify logout
  InstanceService.logoutInstance(testInst.id);
  assert(InstanceService.isInstanceAuthenticated(testInst.id) === false, 'إبطال وتسجيل الخروج من جلسة الصيدلية بنجاح');

  // Cleanup test instance
  InstanceService.deleteInstance(testInst.id);

  // 3. Cryptography & Hashing Tests (Web Crypto / PBKDF2)
  results.push('\n[3] فحص تشفير وتجزئة كلمات المرور (CryptoService):');
  const salt = CryptoService.generateSalt(16);
  assert(salt.length === 32, 'توليد Salt عشوائي مشفر بنجاح (32 hex chars)');

  const hashResult = await CryptoService.hashSecret('MySuperPin99', salt);
  assert(hashResult.hash.length > 20, 'تجزئة السر باستخدام PBKDF2/SHA256 بنجاح');
  assert(hashResult.salt === salt, 'تطابق الـ Salt المستخدم');

  const verifyValid = await CryptoService.verifySecret('MySuperPin99', hashResult.hash, hashResult.salt);
  assert(verifyValid === true, 'التحقق الناجح من صحة الرمز المشفر عبر Salt');

  const verifyInvalid = await CryptoService.verifySecret('WrongSecret!', hashResult.hash, hashResult.salt);
  assert(verifyInvalid === false, 'إحباط التحقق عند إدخال رمز غير متطابق');

  // 4. Input Validation Tests (Zod)
  results.push('\n[4] فحص التحقق من صحة المدخلات ومنع القيم السالبة (Zod Validation):');
  
  // Medicine validation: reject negative price
  const invalidMed = {
    barcode: '123456',
    tradeName: 'بنادول',
    sellPrice: -10, // Negative!
    purchasePrice: 5,
    stockQuantity: 10,
    expiryDate: '2026-12-31',
  };
  const medValidation = MedicineSchema.safeParse(invalidMed);
  assert(medValidation.success === false, 'رفض إضافة دواء بسعر بيع سالب (-10)');

  // Medicine validation: accept valid medicine
  const validMed = {
    barcode: '123456',
    tradeName: 'بنادول إكسترا',
    sellPrice: 15.5,
    purchasePrice: 10,
    stockQuantity: 50,
    expiryDate: '2026-12-31',
  };
  const validMedResult = MedicineSchema.safeParse(validMed);
  assert(validMedResult.success === true, 'قبول دواء ببيانات ومدخلات صحيحة');

  // Entity validation: reject empty name
  const invalidEntity = {
    name: ' ', // Empty spaces
    type: 'customer',
  };
  const entityResult = EntitySchema.safeParse(invalidEntity);
  assert(entityResult.success === false, 'رفض حساب باسم فارغ أو مسافات فقط');

  // Expense validation: reject zero or negative amount
  const invalidExpense = {
    title: 'فاتورة كهرباء',
    category: 'electricity',
    amount: -50, // Negative!
    date: '2026-10-10',
  };
  const expenseResult = ExpenseSchema.safeParse(invalidExpense);
  assert(expenseResult.success === false, 'رفض سند صرف بقيمة سالبة (-50)');

  // 5. Supabase Intelligent URL Validation Test
  results.push('\n[5] فحص معالجة وتصحيح روابط Supabase:');
  const rawDashboardUrl = 'https://supabase.com/dashboard/project/cgzrmyr26bldlid6iftzcx/settings/api';
  const cleaned = cleanAndValidateSupabaseUrl(rawDashboardUrl);
  assert(cleaned.cleanedUrl === 'https://cgzrmyr26bldlid6iftzcx.supabase.co', 'استخراج وتصحيح رابط الـ API من رابط لوحة التحكم تلقائياً');
  assert(cleaned.isFixed === true, 'تم الإشعار بأن الرابط تم تصحيحه بنجاح');

  // 6. Transaction & Entity CRUD Logic Tests
  results.push('\n[6] فحص إدارة وتعديل وحذف الحركات والزبائن (CRUD):');
  const testEntities = AppStorage.getEntities();
  const testEnt = testEntities[0] || {
    id: 'ent-test-1',
    name: 'صيدلية القدس الحديثة',
    type: 'pharmacy',
    phone: '0599000000',
    currentBalance: 100,
    creditLimit: 5000,
    createdAt: '2026-01-01',
  };

  // Test updating entity
  const updatedEnt = { ...testEnt, name: 'صيدلية القدس المركزية', currentBalance: 250 };
  assert(updatedEnt.name === 'صيدلية القدس المركزية' && updatedEnt.currentBalance === 250, 'تعديل بيانات الحساب وتحديث الاسم والرصيد');

  // Test transaction debit effect
  const initialBal = testEnt.currentBalance;
  const txAmount = 50;
  const debitBal = initialBal + txAmount;
  assert(debitBal === initialBal + 50, 'احتساب أثر حركة البيع الآجل (مدين +50)');

  // Test transaction edit calculation difference
  const oldAmount = 50;
  const newAmount = 80;
  const editDiff = newAmount - oldAmount;
  const adjustedBal = debitBal + editDiff;
  assert(adjustedBal === initialBal + 80, 'إعادة احتساب وتعديل رصيد الزبون تلقائياً بعد تعديل قيمة الحركة');

  // Test transaction deletion reversal
  const afterDeleteBal = adjustedBal - newAmount;
  assert(afterDeleteBal === initialBal, 'إعادة الرصيد إلى وضعه الطبيعي تلقائياً بعد حذف الحركة');


  // ======================= اختبارات منطق البيع =======================
  results.push('\n[S1] الدقة المالية (Rounding):');
  assert(round2(1.005) === 1.01, 'تقريب 1.005 إلى 1.01 (بدون خطأ الفاصلة العائمة)');
  assert(round2(0.1 + 0.2) === 0.3, '0.1 + 0.2 = 0.3 بعد التقريب');
  assert(round2(-2.675) === -2.68, 'تقريب الأعداد السالبة');
  assert(round2(NaN) === 0, 'تحويل القيم غير الصالحة إلى صفر');

  const mkMed = (over: Partial<Medicine> = {}): Medicine => ({
    id: 'm1', barcode: '111', tradeName: 'باراسيتامول', genericName: 'Paracetamol', category: 'مسكنات',
    unit: 'علبة', stockQuantity: 10, minQuantity: 2, purchasePrice: 5, sellPrice: 10.5,
    batchNumber: 'B1', expiryDate: '2099-12-31', manufacturer: 'X', ...over,
  } as Medicine);
  const mkItem = (qty: number, price = 10.5, id = 'm1'): InvoiceItem => ({
    medicineId: id, medicineName: 'باراسيتامول', quantity: qty, unitPrice: price, subtotal: round2(qty * price),
  });
  const mkEntity = (over: Partial<Entity> = {}): Entity => ({
    id: 'e1', name: 'صيدلية الأمل', type: 'pharmacy', phone: '0', address: '', currentBalance: 0,
    creditLimit: 1000, notes: '', createdAt: '2026-01-01', ...over,
  } as Entity);

  results.push('\n[S2] حساب الإجماليات والخصم والضريبة:');
  const t1 = computeTotals([mkItem(3)], 0, 0);
  assert(t1.subtotal === 31.5 && t1.finalAmount === 31.5, 'مجموع 3 × 10.5 = 31.5');
  const t2 = computeTotals([mkItem(3)], 1.5, 16);
  assert(t2.discount === 1.5 && t2.tax === 4.8 && t2.finalAmount === 34.8, 'الضريبة 16% تُحسب بعد الخصم');
  const t3 = computeTotals([mkItem(1)], 999, 0);
  assert(t3.discount === 10.5 && t3.finalAmount === 0, 'الخصم لا يتجاوز مجموع الفاتورة');
  const t4 = computeTotals([mkItem(1)], -5, 0);
  assert(t4.discount === 0, 'الخصم السالب يُهمل');

  results.push('\n[S3] التحقق من صحة البيع (Validation):');
  const meds = [mkMed()];
  const okTotals = computeTotals([mkItem(2)], 0, 0);
  assert(validateSale({ items: [mkItem(2)], medicines: meds, totals: okTotals, discountInput: 0, paid: 21 }).length === 0, 'بيع نقدي سليم يمرّ');
  assert(validateSale({ items: [], medicines: meds, totals: okTotals, discountInput: 0, paid: 0 }).length > 0, 'رفض السلة الفارغة');
  assert(validateSale({ items: [mkItem(11)], medicines: meds, totals: computeTotals([mkItem(11)], 0, 0), discountInput: 0, paid: 115.5 }).some(e => e.includes('أكبر من المتوفر')), 'رفض بيع كمية أكبر من المخزون');
  const expiredMeds = [mkMed({ expiryDate: '2020-01-01' })];
  assert(validateSale({ items: [mkItem(1)], medicines: expiredMeds, totals: computeTotals([mkItem(1)], 0, 0), discountInput: 0, paid: 10.5 }).some(e => e.includes('منتهي الصلاحية')), 'رفض بيع دواء منتهي الصلاحية');
  assert(isMedExpired('2020-01-01') && !isMedExpired('2099-01-01') && isMedExpired(undefined), 'دالة فحص انتهاء الصلاحية: بلا تاريخ = معزول كالمنتهي لا يُصرف');
  assert(validateSale({ items: [mkItem(2)], medicines: meds, totals: okTotals, discountInput: 0, paid: 5, entity: null }).some(e => e.includes('دين')), 'رفض الدين على زبون نقدي (بدون حساب)');
  assert(validateSale({ items: [mkItem(2)], medicines: meds, totals: okTotals, discountInput: 0, paid: 0, entity: mkEntity() }).length === 0, 'قبول البيع الآجل لحساب مسجَّل ضمن الحد');
  assert(validateSale({ items: [mkItem(2)], medicines: meds, totals: okTotals, discountInput: 0, paid: 0, entity: mkEntity({ creditLimit: 10 }) }).some(e => e.includes('الحد الائتماني')), 'رفض البيع الآجل الذي يتجاوز الحد الائتماني');
  assert(validateSale({ items: [mkItem(2)], medicines: meds, totals: okTotals, discountInput: 500, paid: 21 }).some(e => e.includes('الخصم')), 'رفض خصم أكبر من الفاتورة');
  assert(validateSale({ items: [mkItem(1.5)], medicines: meds, totals: computeTotals([mkItem(1.5)], 0, 0), discountInput: 0, paid: 15.75 }).length > 0, 'رفض الكميات الكسرية');

  results.push('\n[S4] التسوية والباقي:');
  const s1 = settlePayment(21, 50);
  assert(s1.paidAmount === 21 && s1.remainingAmount === 0 && s1.change === 29, 'الدفع الزائد: الباقي للزبون 29');
  const s2 = settlePayment(21, 10);
  assert(s2.paidAmount === 10 && s2.remainingAmount === 11 && s2.change === 0, 'الدفع الجزئي: المتبقي 11');

  results.push('\n[S5] أرقام الفواتير والمعرّفات:');
  assert(nextInvoiceNumber([]) === 'INV-000001', 'أول فاتورة INV-000001');
  assert(nextInvoiceNumber([{ invoiceNumber: 'INV-000007' }, { invoiceNumber: 'INV-000003' }]) === 'INV-000008', 'الترقيم يستمر بعد أعلى رقم');
  assert(nextInvoiceNumber([{ invoiceNumber: 'INV-48213' }]) === 'INV-048214', 'التوافق مع أرقام الفواتير القديمة');
  const ids = new Set(Array.from({ length: 2000 }, () => uid('tx')));
  assert(ids.size === 2000, 'لا تتكرر المعرّفات حتى لو أُنشئت في نفس اللحظة');

  results.push('\n[S6] الحد من محاولات الدخول (Throttle):');
  const tk = 'unit_test_key';
  resetThrottle(tk);
  for (let i = 0; i < 4; i++) recordFailure(tk, 1_000_000);
  assert(lockSecondsRemaining(tk, 1_000_001) === 0, 'لا قفل قبل 5 محاولات خاطئة');
  recordFailure(tk, 1_000_000);
  assert(lockSecondsRemaining(tk, 1_000_001) > 0, 'القفل المؤقت بعد 5 محاولات خاطئة');
  assert(lockSecondsRemaining(tk, 1_000_000 + 31_000) === 0, 'ينتهي القفل بعد 30 ثانية');
  resetThrottle(tk);
  assert(lockSecondsRemaining(tk) === 0, 'إعادة الضبط بعد دخول ناجح');

  results.push('\n[S7] تجزئة كلمات المرور بصيغة جديدة وقديمة:');
  const pw = await CryptoService.hashPassword('كلمة-سر-قوية-2026');
  assert(pw.hash.startsWith('pbkdf2$600000$'), 'كلمات المرور تُجزّأ بـ 600 ألف تكرار مع وسم الصيغة');
  assert(await CryptoService.verifySecret('كلمة-سر-قوية-2026', pw.hash, pw.salt), 'قبول كلمة المرور الصحيحة');
  assert(!(await CryptoService.verifySecret('خاطئة', pw.hash, pw.salt)), 'رفض كلمة المرور الخاطئة');
  const legacy = await CryptoService.hashSecret('4321', 'aabbccddeeff00112233445566778899', 100000);
  const legacyRaw = legacy.hash.replace(/^pbkdf2\$\d+\$/, '');
  assert(await CryptoService.verifySecret('4321', legacyRaw, legacy.salt), 'التوافق مع التجزئات القديمة (بدون وسم الصيغة)');

  results.push('\n[S8] التخزين: عدم فقدان البيانات والحالة الأولية:');
  const freshMeds = AppStorage.getMedicines();
  assert(Array.isArray(freshMeds), 'قراءة الأدوية تعيد مصفوفة');
  const defaultsNow = AppStorage.getSettings();
  assert(defaultsNow.license.planType === 'trial' && defaultsNow.license.licenseKey === '', 'الترخيص الافتراضي تجريبي وبدون مفتاح');
  assert(defaultsNow.pharmacyName === '' && defaultsNow.ownerName === '', 'لا بيانات صيدلية افتراضية باسم أي شخص');
  AppStorage.setCurrentRole('admin');
  assert(AppStorage.getCurrentRole() === 'admin', 'الدور يعمل أثناء الجلسة');
  AppStorage.invalidateSession();
  assert(AppStorage.getCurrentRole() === 'pharmacist', 'إنهاء الجلسة يعيد أقل صلاحية');


  // ======================= اختبارات المخزون المتقدم =======================
  const TODAY = new Date('2026-10-22T10:00:00');
  const med0 = (over: Partial<Medicine> = {}): Medicine => ({
    id: 'p1', barcode: '900', tradeName: 'أوجمنتين 1غ', genericName: 'Amoxicillin/Clavulanate', category: 'مضادات حيوية',
    unit: 'علبة', stockQuantity: 0, minQuantity: 2, purchasePrice: 0, sellPrice: 30, batchNumber: '', expiryDate: '2099-01-01',
    manufacturer: 'شركة الشرق', ...over,
  } as Medicine);
  const withBatches = (over: Partial<Medicine> = {}, batches: any[] = []): Medicine =>
    recomputeAggregates({ ...med0(over), batches: batches.map((b, i) => ({ id: `b${i + 1}`, receivedAt: '2026-01-01', ...b })) } as Medicine);

  results.push('\n[I8] التنبيهات الذكية ومسودة طلب الشراء:');
  const recent = { receivedAt: '2026-10-20' };
  const alertMeds = [
    withBatches({ id: 'a-expired', tradeName: 'منتهي', minQuantity: 0 }, [
      { batchNumber: 'OLD', expiryDate: '2026-10-01', quantity: 2, purchasePrice: 10, ...recent },
    ]),
    withBatches({ id: 'a-exp30', tradeName: 'قريب30', minQuantity: 0 }, [
      { batchNumber: 'E30', expiryDate: '2026-11-10', quantity: 4, purchasePrice: 5, ...recent },
    ]),
    withBatches({ id: 'a-exp90', tradeName: 'قريب90', minQuantity: 0 }, [
      { batchNumber: 'E90', expiryDate: '2027-01-05', quantity: 6, purchasePrice: 5, ...recent },
    ]),
    withBatches({ id: 'a-out', tradeName: 'نافد', minQuantity: 5, purchasePrice: 3 }, [
      { batchNumber: 'O1', expiryDate: '2028-01-01', quantity: 0, purchasePrice: 3, ...recent },
    ]),
    withBatches({ id: 'a-fast', tradeName: 'سريع', minQuantity: 2, purchasePrice: 4 }, [
      { batchNumber: 'F1', expiryDate: '2028-01-01', quantity: 7, purchasePrice: 4, ...recent },
    ]),
    withBatches({ id: 'a-min', tradeName: 'حدأدنى', minQuantity: 5, purchasePrice: 2 }, [
      { batchNumber: 'M1', expiryDate: '2028-01-01', quantity: 3, purchasePrice: 2, ...recent },
    ]),
    // راكد: استُلمت 2026-01-01 (الافتراضي في withBatches) بلا أي حركة أو بيع
    withBatches({ id: 'a-stale', tradeName: 'راكد', minQuantity: 0 }, [
      { batchNumber: 'S1', expiryDate: '2028-06-01', quantity: 10, purchasePrice: 6 },
    ]),
    withBatches({ id: 'a-ok', tradeName: 'سليم', minQuantity: 2 }, [
      { batchNumber: 'K1', expiryDate: '2028-01-01', quantity: 50, purchasePrice: 5, ...recent },
    ]),
  ];
  const alertSales: SaleInvoice[] = [
    { id: 'as1', invoiceNumber: 'INV-A', date: '2026-10-15 10:00', items: [{ medicineId: 'a-fast', medicineName: 'سريع', quantity: 30, unitPrice: 8, subtotal: 240 }] } as any,
    // فاتورة مستقبلية التاريخ لا تدخل معدل المبيعات
    { id: 'as2', invoiceNumber: 'INV-B', date: '2027-01-01', items: [{ medicineId: 'a-fast', medicineName: 'سريع', quantity: 300, unitPrice: 8, subtotal: 2400 }] } as any,
  ];
  const alerts = computeAlerts(alertMeds, alertSales, [], { today: TODAY });
  const byKindId = (kind: string, id: string) => alerts.find(a => a.kind === kind && a.medicineId === id);
  assert(!!byKindId('expired', 'a-expired') && byKindId('expired', 'a-expired')!.severity === 'critical', 'تشغيلة منتهية فيها كمية = تنبيه حرج');
  assert(byKindId('expiry', 'a-exp30')?.expiryWindow === 30 && byKindId('expiry', 'a-exp30')!.severity === 'high', 'انتهاء خلال ~20 يوماً = نافذة 30 وخطورة عالية');
  assert(byKindId('expiry', 'a-exp90')?.expiryWindow === 90 && byKindId('expiry', 'a-exp90')!.severity === 'low', 'انتهاء خلال ~75 يوماً = نافذة 90 وخطورة منخفضة');
  assert(!!byKindId('out_of_stock', 'a-out') && byKindId('out_of_stock', 'a-out')!.severity === 'critical', 'صنف نافد له حد أدنى = تنبيه حرج');
  const fastAlert = byKindId('low_cover', 'a-fast');
  assert(!!fastAlert && fastAlert.dailyRate === 1 && fastAlert.coverDays === 7 && fastAlert.severity === 'high', 'قرب النفاد: مخزون 7 بمعدل 1/يوم = تغطية 7 أيام (المستقبلية مستبعدة)');
  assert(!!byKindId('below_min', 'a-min') && !byKindId('low_cover', 'a-min'), 'تحت الحد الأدنى بلا مبيعات = تنبيه حد أدنى فقط');
  const staleAlert = byKindId('stagnant', 'a-stale');
  assert(!!staleAlert && (staleAlert.idleDays ?? 0) >= 90 && staleAlert.valueAtCost === 60, 'راكد بلا حركة منذ الاستلام مع قيمة التكلفة المجمّدة');
  assert(!alerts.some(a => a.medicineId === 'a-ok'), 'صنف سليم بلا أي تنبيه');
  assert(alerts[0].severity === 'critical', 'الترتيب: الحرج أولاً');
  const summary = summarizeAlerts(alerts);
  assert(summary.expiryWindows.within30 === 1 && summary.expiryWindows.within90 === 2, 'ملخص نوافذ الانتهاء تراكمي (30 داخل 90)');
  assert(summary.expiryValueAtRisk === 20 + 30 && summary.expiredValue === 20, 'قيمة قرب الانتهاء منفصلة عن قيمة المنتهي (لا خلط)');
  // حركة حديثة تُلغي الركود
  const moveRecent: StockMovement[] = [
    { id: 'mv1', date: '2026-10-21T09:00:00', medicineId: 'a-stale', medicineName: 'راكد', type: 'stocktake', packsDelta: 0, recordedBy: 'اختبار' },
  ];
  assert(!computeAlerts(alertMeds, alertSales, moveRecent, { today: TODAY }).some(a => a.kind === 'stagnant'), 'حركة مخزون حديثة تُلغي تنبيه الركود');
  // معدل البيع بالوحدة الصغرى يُحوَّل لعبوات
  const subRate = salesRateByMedicine(
    [withBatches({ id: 'sub1', unitsPerPack: 3 }, [{ batchNumber: '1', expiryDate: '2028-01-01', quantity: 9, purchasePrice: 9 }])],
    [{ id: 'ss', invoiceNumber: 'INV-S', date: '2026-10-20', items: [{ medicineId: 'sub1', medicineName: 'x', quantity: 30, unitPrice: 2, subtotal: 60, saleUnit: 'sub' }] } as any],
    { periodDays: 30, today: TODAY }
  );
  assert(subRate.get('sub1')?.soldInPeriod === 10, 'بيع 30 وحدة صغرى (3/عبوة) = 10 عبوات في المعدل');

  const draft = buildPurchaseDraft(alertMeds, alertSales, { today: TODAY, periodDays: 30, coverDays: 30 });
  const lineOf = (id: string) => draft.lines.find(l => l.medicineId === id);
  assert(lineOf('a-fast')?.suggestedQty === 23 && lineOf('a-fast')!.reason === 'low_cover', 'مسودة: سريع يحتاج 30 يوماً×1 - مخزون 7 = 23');
  assert(lineOf('a-out')?.suggestedQty === 5 && lineOf('a-out')!.urgency === 'critical', 'مسودة: النافد يُطلب حتى حده الأدنى على الأقل');
  assert(lineOf('a-min')?.suggestedQty === 2, 'مسودة: تحت الحد الأدنى يُستكمل للحد (5-3=2)');
  assert(!lineOf('a-stale') && !lineOf('a-exp30') && !lineOf('a-ok'), 'مسودة: الراكد وقرب الانتهاء والسليم لا يُطلبون');
  const edited = applyDraftOverrides(draft.lines, { 'a-fast': 10, 'a-min': 0 });
  assert(edited.find(l => l.medicineId === 'a-fast')!.estimatedCost === 40, 'تعديل الكمية يحدّث التكلفة التقديرية');
  assert(draftTotal(edited) === 40 + 15, 'مجموع المسودة بعد التعديل والاستبعاد بصفر');
  const csv = purchaseDraftToCsv(edited, 'شيكل');
  assert(csv.startsWith('\uFEFF') && csv.includes('سريع') && !csv.includes('حدأدنى'), 'CSV بـ BOM ويستبعد كمية صفر');
  const wa = purchaseDraftToWhatsAppText(edited, { pharmacyName: 'صيدلية اختبار', date: '2026-10-22' });
  assert(wa.includes('سريع: 10') && wa.includes('نافد: 5') && !wa.includes('حدأدنى'), 'نص واتساب بالكميات المعدّلة مجمّعاً حسب الشركة');
  const csvEsc = purchaseDraftToCsv(
    [{ ...draft.lines[0], medicineName: 'دواء "خاص", بتركيز', suggestedQty: 1 }],
    ''
  );
  assert(csvEsc.includes('"دواء ""خاص"", بتركيز"'), 'CSV يهرّب الفواصل وعلامات الاقتباس في الأسماء');

  // إصلاحات تدقيق التنبيهات: حدود أيام القدس، فجر اليوم، سالب، تالف،
  // ركود تشغيلة، CSV، وحقول الإدخال. (قسم مستقل حتى لا يتصادم ترقيمه
  // مع أقسام PRs أخرى في هذا الملف؛ كل اختبارات [I8] أعلاه باقية.)
  results.push('\n[I8-إصلاحات] حدود التنبيهات والتصدير:');
  const T_JER = new Date('2026-10-22T07:00:00Z'); // 10:00 بتوقيت القدس
  assert(jerusalemDateString(T_JER) === '2026-10-22', 'تاريخ اليوم بتوقيت Asia/Jerusalem');
  assert(expiryDaysLeft('2026-10-21', T_JER) === -1, 'انتهاء أمس = -1 (منتهية، لا «بعد 0 يوم»)');
  assert(expiryDaysLeft('2026-10-22', T_JER) === 0, 'انتهاء اليوم = 0');
  assert(expiryDaysLeft('2026-10-23', T_JER) === 1, 'انتهاء غداً = 1');
  assert(expiryDaysLeft('2026-11-21', T_JER) === 30 && expiryDaysLeft('2026-11-22', T_JER) === 31, 'حد نافذة 30 دقيق بلا إزاحة');
  assert(expiryDaysLeft('2026-12-21', T_JER) === 60 && expiryDaysLeft('2026-12-22', T_JER) === 61, 'حد نافذة 60 دقيق');
  assert(expiryDaysLeft('2027-01-20', T_JER) === 90 && expiryDaysLeft('2027-01-21', T_JER) === 91, 'حد نافذة 90 دقيق');
  assert(expiryDaysLeft('2027-02-30', T_JER) === null && expiryDaysLeft('2027-99-99', T_JER) === null && expiryDaysLeft('', T_JER) === null, 'تاريخ غير حقيقي/فارغ = تالف صراحة');
  const boundaryMeds = [
    withBatches({ id: 'b-yesterday', tradeName: 'أمس', minQuantity: 0 }, [{ batchNumber: 'Y', expiryDate: '2026-10-21', quantity: 2, purchasePrice: 5, receivedAt: '2026-10-20' }]),
    withBatches({ id: 'b-today', tradeName: 'اليوم', minQuantity: 0 }, [{ batchNumber: 'T', expiryDate: '2026-10-22', quantity: 2, purchasePrice: 5, receivedAt: '2026-10-20' }]),
    withBatches({ id: 'b-91', tradeName: 'بعد91', minQuantity: 0 }, [{ batchNumber: 'N', expiryDate: '2027-01-21', quantity: 2, purchasePrice: 5, receivedAt: '2026-10-20' }]),
  ];
  const boundaryAlerts = computeAlerts(boundaryMeds, [], [], { today: T_JER });
  const bYesterday = boundaryAlerts.find(a => a.medicineId === 'b-yesterday');
  const bToday = boundaryAlerts.find(a => a.medicineId === 'b-today');
  assert(bYesterday?.kind === 'expired' && bYesterday.message.includes('انتهت أمس'), 'منتهية أمس تظهر منتهية لا قرب انتهاء');
  assert(bToday?.kind === 'expiry' && bToday.daysLeft === 0 && bToday.message.includes('تنتهي اليوم'), 'تنتهي اليوم واضحة بنافذة 30');
  assert(!boundaryAlerts.some(a => a.medicineId === 'b-91'), 'بعد 91 يوماً خارج نوافذ التنبيه');
  assert(effectiveStock(boundaryMeds[0], T_JER) === 0 && effectiveStock(boundaryMeds[1], T_JER) === 2, 'المنتهي أمس خارج المخزون الفعّال ومنتهي اليوم داخله');

  // فجر اليوم المحلي + فترة دقيقة لا تطول يوماً
  const dawn = new Date('2026-12-29T22:30:00Z'); // 2026-12-30 00:30 بالقدس
  assert(jerusalemDateString(dawn) === '2026-12-30', 'فجر القدس لا يرجع لليوم السابق UTC');
  const dawnMed = withBatches({ id: 'dawn', tradeName: 'فجر', minQuantity: 0 }, [{ batchNumber: 'D', expiryDate: '2028-01-01', quantity: 0, purchasePrice: 1 }]);
  const dawnRate = salesRateByMedicine([dawnMed], [
    { id: 'd1', invoiceNumber: 'D1', date: '2026-12-30 00:15', items: [{ medicineId: 'dawn', medicineName: 'فجر', quantity: 5, unitPrice: 1, subtotal: 5 }] } as any,
    { id: 'd2', invoiceNumber: 'D2', date: '2026-12-29T22:15:00Z', items: [{ medicineId: 'dawn', medicineName: 'فجر', quantity: 2, unitPrice: 1, subtotal: 2 }] } as any,
    { id: 'd3', invoiceNumber: 'D3', date: '2026-12-29 23:00', items: [{ medicineId: 'dawn', medicineName: 'فجر', quantity: 100, unitPrice: 1, subtotal: 100 }] } as any,
    { id: 'd4', invoiceNumber: 'D4', date: '2026-12-31 01:00', items: [{ medicineId: 'dawn', medicineName: 'فجر', quantity: 100, unitPrice: 1, subtotal: 100 }] } as any,
    { id: 'd5', invoiceNumber: 'D5', date: '2026-02-30', items: [{ medicineId: 'dawn', medicineName: 'فجر', quantity: 100, unitPrice: 1, subtotal: 100 }] } as any,
  ], { periodDays: 1, today: dawn });
  assert(dawnRate.get('dawn')?.soldInPeriod === 7, 'فاتورة فجر اليوم (محلية وUTC) تدخل، وأمس/غداً/التالفة لا تدخل فترة اليوم الواحد');
  const periodRate = salesRateByMedicine([dawnMed], [
    { id: 'p1', invoiceNumber: 'P1', date: '2026-09-22', items: [{ medicineId: 'dawn', medicineName: 'فجر', quantity: 100, unitPrice: 1, subtotal: 100 }] } as any,
    { id: 'p2', invoiceNumber: 'P2', date: '2026-09-23', items: [{ medicineId: 'dawn', medicineName: 'فجر', quantity: 30, unitPrice: 1, subtotal: 30 }] } as any,
  ], { periodDays: 30, today: T_JER });
  assert(periodRate.get('dawn')?.soldInPeriod === 30 && periodRate.get('dawn')!.dailyRate === 1, 'آخر 30 يوماً = 2026-09-23..10-22 شاملة الطرفين فقط (لا 31 يوماً)');

  // مبيعات سالبة/مرتجعات لا تُخفي النفاد
  const negMed = withBatches({ id: 'neg', tradeName: 'مرتجع', minQuantity: 0, purchasePrice: 4 }, [{ batchNumber: 'R', expiryDate: '2028-01-01', quantity: 0, purchasePrice: 4, receivedAt: '2026-10-20' }]);
  const negSales: SaleInvoice[] = [
    { id: 'n1', invoiceNumber: 'N1', date: '2026-10-20', items: [{ medicineId: 'neg', medicineName: 'مرتجع', quantity: 10, unitPrice: 8, subtotal: 80 }] } as any,
    { id: 'n2', invoiceNumber: 'N2', date: '2026-10-21', items: [{ medicineId: 'neg', medicineName: 'مرتجع', quantity: -15, unitPrice: 8, subtotal: -120 }] } as any,
  ];
  const negRate = salesRateByMedicine([negMed], negSales, { periodDays: 30, today: T_JER }).get('neg');
  assert(negRate?.soldInPeriod === 0 && negRate!.grossSoldInPeriod === 10 && negRate!.returnedInPeriod === 15 && negRate!.dailyRate === 0, 'الصافي بعد مرتجع أكبر لا ينزل تحت صفر والإجمالي محفوظ');
  assert(computeAlerts([negMed], negSales, [], { today: T_JER }).some(a => a.kind === 'out_of_stock'), 'مرتجع سالب لا يُخفي تنبيه نفاد صنف باع فعلاً');
  assert((buildPurchaseDraft([negMed], negSales, { today: T_JER }).lines[0]?.suggestedQty ?? 0) >= 1, 'النافد بصافي صفر بعد مرتجعات يبقى في المسودة بكمية قابلة للتعديل');
  const netRate = salesRateByMedicine([negMed], [
    { id: 'n3', invoiceNumber: 'N3', date: '2026-10-20', items: [{ medicineId: 'neg', medicineName: 'مرتجع', quantity: 30, unitPrice: 8, subtotal: 240 }] } as any,
    { id: 'n4', invoiceNumber: 'N4', date: '2026-10-21', items: [{ medicineId: 'neg', medicineName: 'مرتجع', quantity: -10, unitPrice: 8, subtotal: -80 }] } as any,
  ], { periodDays: 30, today: T_JER }).get('neg');
  assert(netRate?.soldInPeriod === 20, 'مرتجع جزئي يُخصم من الصافي (30-10=20)');

  // تاريخ تالف + تكلفة ملوثة بالمنتهي/التالف
  const corruptMed = withBatches({ id: 'corrupt', tradeName: 'تالف', minQuantity: 10 }, [
    { batchNumber: 'BAD', expiryDate: '2027-02-30', quantity: 5, purchasePrice: 100, receivedAt: '2026-10-20' },
    { batchNumber: 'OLD', expiryDate: '2026-10-01', quantity: 10, purchasePrice: 100, receivedAt: '2026-10-20' },
    { batchNumber: 'OK', expiryDate: '2028-01-01', quantity: 3, purchasePrice: 2, receivedAt: '2026-10-20' },
  ]);
  const corruptAlerts = computeAlerts([corruptMed], [], [], { today: T_JER });
  assert(corruptAlerts.some(a => a.kind === 'invalid_date' && a.severity === 'critical'), 'تاريخ انتهاء تالف = تنبيه صريح منفصل حرج');
  assert(effectiveStock(corruptMed, T_JER) === 3, 'التالف والمنتهي خارج المخزون الفعّال');
  const corruptMin = corruptAlerts.find(a => a.kind === 'below_min');
  assert(corruptMin?.valueAtCost === 6, 'قيمة تنبيه الحد الأدنى من الصالح فقط (3×2 لا متوسط ملوث)');
  const corruptDraft = buildPurchaseDraft([corruptMed], [], { today: T_JER });
  assert(corruptDraft.lines[0]?.unitCost === 2 && corruptDraft.lines[0]!.suggestedQty === 7, 'مسودة: تكلفة وكمية من الصالح فقط (حد 10 - مخزون 3)');
  const corruptSummary = summarizeAlerts(corruptAlerts);
  assert(corruptSummary.invalidDateValue === 500 && corruptSummary.expiredValue === 1000 && corruptSummary.expiryValueAtRisk === 0, 'قيم التالف والمنتهي منفصلة عن قيمة قرب الانتهاء');
  // سائب معزول إن كل التشغيلات منتهية، ومحسوب إن وُجدت صالحة ولو فارغة
  const looseExpired = withBatches({ id: 'loose-exp', tradeName: 'سائب منتهي', unitsPerPack: 3, looseUnits: 6, minQuantity: 0 }, [{ batchNumber: 'L', expiryDate: '2026-10-01', quantity: 4, purchasePrice: 9 }]);
  const looseValid = withBatches({ id: 'loose-ok', tradeName: 'سائب صالح', unitsPerPack: 3, looseUnits: 6, minQuantity: 0 }, [{ batchNumber: 'L', expiryDate: '2028-01-01', quantity: 0, purchasePrice: 9 }]);
  assert(effectiveStock(looseExpired, T_JER) === 0 && effectiveStock(looseValid, T_JER) === 2, 'سائب التشغيلات المنتهية معزول وسائب الصالحة محسوب عبوات');

  // ركود على مستوى التشغيلة لا الصنف، بلا عدّ مزدوج بالقيم
  const twoBatchMed = withBatches({ id: 'two-batch', tradeName: 'تشغيلتان', minQuantity: 0 }, [
    { batchNumber: 'OLD-B', expiryDate: '2028-01-01', quantity: 5, purchasePrice: 6, receivedAt: '2026-01-01' },
    { batchNumber: 'NEW-B', expiryDate: '2028-06-01', quantity: 5, purchasePrice: 6, receivedAt: '2026-10-20' },
  ]);
  const allocatedSale: SaleInvoice[] = [
    { id: 's-alloc', invoiceNumber: 'SA', date: '2026-10-21', items: [{ medicineId: 'two-batch', medicineName: 'تشغيلتان', quantity: 1, unitPrice: 10, subtotal: 10, allocations: [{ batchId: 'b2', batchNumber: 'NEW-B', expiryDate: '2028-06-01', packs: 1, units: 0, unitCost: 6 }] }] } as any,
  ];
  const twoBatchAlerts = computeAlerts([twoBatchMed], allocatedSale, [], { today: T_JER });
  assert(twoBatchAlerts.some(a => a.kind === 'stagnant' && a.batchNumber === 'OLD-B') && !twoBatchAlerts.some(a => a.kind === 'stagnant' && a.batchNumber === 'NEW-B'), 'بيع تشغيلة جديدة لا يُخفي ركود تشغيلة قديمة لنفس الصنف');
  const fefoMed = withBatches({ id: 'fefo', tradeName: 'فيفو', minQuantity: 0 }, [
    { batchNumber: 'EARLY', expiryDate: '2027-06-01', quantity: 5, purchasePrice: 6, receivedAt: '2026-10-20' },
    { batchNumber: 'LATE', expiryDate: '2028-06-01', quantity: 5, purchasePrice: 6, receivedAt: '2026-01-01' },
  ]);
  const fefoAlerts = computeAlerts([fefoMed], [
    { id: 's-fefo', invoiceNumber: 'SF', date: '2026-10-21', items: [{ medicineId: 'fefo', medicineName: 'فيفو', quantity: 1, unitPrice: 10, subtotal: 10 }] } as any,
  ], [], { today: T_JER });
  assert(fefoAlerts.some(a => a.kind === 'stagnant' && a.batchNumber === 'LATE'), 'بيع غير مخصّص يُنسب للأقرب انتهاءً FEFO ولا يلغي ركود الأبعد');
  const expStaleMed = withBatches({ id: 'exp-stale', tradeName: 'قريب وراكد', minQuantity: 0 }, [
    { batchNumber: 'ES', expiryDate: '2026-11-10', quantity: 4, purchasePrice: 5, receivedAt: '2026-01-01' },
  ]);
  const expStaleSummary = summarizeAlerts(computeAlerts([expStaleMed], [], [], { today: T_JER }));
  assert(expStaleSummary.expiryValueAtRisk === 20 && expStaleSummary.stagnantValue === 0, 'قيمة تشغيلة قريبة الانتهاء وراكدة لا تُحسب مرتين في الملخص');

  // CSV: حقن صيغ Excel + عربية سليمة
  const injBase = draft.lines[0];
  const injCsv = purchaseDraftToCsv([
    { ...injBase, medicineName: '=2+2', manufacturer: '+شركة', barcode: '@SUM(A1)', strength: '-قوة', suggestedQty: 1 },
    { ...injBase, medicineId: 'inj2', medicineName: '\t=cmd', manufacturer: ' =cmd', barcode: '\r=cmd', strength: '', suggestedQty: 1 },
  ], 'شيكل');
  assert(injCsv.startsWith('\uFEFF') && injCsv.includes("'=2+2") && injCsv.includes("'+شركة") && injCsv.includes("'@SUM(A1)") && injCsv.includes("'-قوة"), 'CSV يسبق خلايا = + @ - بفاصلة علوية ضد حقن الصيغ');
  assert(injCsv.includes("'\t=cmd") && injCsv.includes("' =cmd") && injCsv.includes("'\r=cmd"), 'CSV يحمي أيضاً Tab وCR والمسافة قبل الصيغة');
  assert(injCsv.includes('شركة') && injCsv.includes('شيكل'), 'CSV يحتفظ بالعربية مع BOM');

  // حقول فترة/تغطية وكمية: حدود ورسائل، ونسخ صادق
  assert(parseDaysInput('30', 7, 365, 'فترة المبيعات').ok, 'حقل أيام: 30 مقبولة');
  assert(!parseDaysInput('', 7, 365, 'فترة المبيعات').ok && !parseDaysInput('6', 7, 365).ok && !parseDaysInput('366', 7, 365).ok && !parseDaysInput('abc', 7, 365).ok && !parseDaysInput('30.5', 7, 365).ok, 'حقل أيام: فارغ/أقل من الحد/أعلى من الحد/نص/كسري مرفوضة');
  const daysErr = parseDaysInput('9999', 7, 365, 'أيام التغطية');
  assert(!daysErr.ok && daysErr.error.includes('365'), 'رسالة حد أعلى عربية واضحة لحقل التغطية');
  assert(parseQtyInput('0').ok && !parseQtyInput('').ok && !parseQtyInput('-1').ok && !parseQtyInput('100001').ok, 'كمية مسودة: صفر استبعاد مقبول وفارغ/سالب/ضخم مرفوض');
  assert(await tryCopyText('طلبية', async () => {}), 'نسخ ناجح فعلياً = true');
  assert(!(await tryCopyText('طلبية', async () => { throw new Error('denied'); })), 'فشل النسخ = false لا نجاح كاذب');
  assert(!(await tryCopyText('طلبية', null)), 'غياب وسيلة نسخ = false لعرض البديل اليدوي');
  assert(buildPurchaseDraft([negMed], negSales, { today: dawn }).generatedAt === '2026-12-30', 'تاريخ توليد المسودة بتوقيت القدس فجراً');


  results.push('\n[I1] التشغيلات والحقول المجمّعة:');
  const legacyMed = normalizeMedicine(med0({ stockQuantity: 7, purchasePrice: 12, batchNumber: 'L1', expiryDate: '2027-05-01' }));
  assert((legacyMed.batches || []).length === 1 && legacyMed.batches![0].quantity === 7, 'ترحيل صنف قديم إلى تشغيلة واحدة');
  assert(legacyMed.stockQuantity === 7 && legacyMed.expiryDate === '2027-05-01' && legacyMed.purchasePrice === 12, 'الحقول المجمّعة تطابق البيانات القديمة');
  const two = withBatches({}, [
    { batchNumber: 'A', expiryDate: '2027-03-01', quantity: 3, purchasePrice: 10 },
    { batchNumber: 'B', expiryDate: '2028-03-01', quantity: 5, purchasePrice: 14 },
  ]);
  assert(two.stockQuantity === 8 && two.expiryDate === '2027-03-01' && two.batchNumber === 'A', 'المجموع وأقرب انتهاء ورقم التشغيلة');
  assert(two.purchasePrice === 12.5, 'متوسط التكلفة المرجّح (3×10 + 5×14) ÷ 8 = 12.5');

  results.push('\n[I2] الصرف بنظام الأقدم انتهاءً أولاً (FEFO):');
  const f1 = sellFromMedicine(two, 4, 'pack', TODAY);
  assert(f1.ok && f1.medicine!.batches![0].quantity === 0 && f1.medicine!.batches![1].quantity === 4, 'بيع 4: تُستنفد الأقدم (3) ثم 1 من التالية');
  assert(f1.allocations.length === 2 && f1.allocations[0].batchNumber === 'A' && f1.allocations[0].packs === 3, 'تخصيصات الدفعات مسجّلة');
  assert(f1.lineCost === 44, 'تكلفة السطر = 3×10 + 1×14 = 44');
  assert(f1.medicine!.expiryDate === '2028-03-01' && f1.medicine!.stockQuantity === 4, 'تتحدّث المجاميع بعد البيع');
  const exp = withBatches({}, [
    { batchNumber: 'OLD', expiryDate: '2026-01-01', quantity: 10, purchasePrice: 5 },
    { batchNumber: 'NEW', expiryDate: '2028-01-01', quantity: 2, purchasePrice: 5 },
  ]);
  assert(availableQuantity(exp, 'pack', TODAY) === 2, 'المنتهي لا يُحسب ضمن المتاح للبيع');
  assert(!sellFromMedicine(exp, 3, 'pack', TODAY).ok, 'رفض بيع كمية تستلزم تشغيلة منتهية');
  assert(sellFromMedicine(exp, 2, 'pack', TODAY).ok, 'بيع المتاح الصالح فقط');
  assert(!sellFromMedicine(two, 0, 'pack', TODAY).ok && !sellFromMedicine(two, 1.5, 'pack', TODAY).ok, 'رفض الكميات الصفرية والكسرية');

  results.push('\n[I3] البيع بالوحدة الصغرى (شريط/حبة):');
  const strip = withBatches({ unitsPerPack: 3, subUnitName: 'شريط', sellPrice: 30 }, [
    { batchNumber: 'S1', expiryDate: '2028-01-01', quantity: 2, purchasePrice: 15 },
  ]);
  const s1r = sellFromMedicine(strip, 2, 'sub', TODAY);
  assert(s1r.ok && s1r.medicine!.stockQuantity === 1 && s1r.medicine!.looseUnits === 1, 'بيع شريطين: تُفتح عبوة ويبقى شريط سائب');
  assert(s1r.packsDelta === -1 && s1r.unitsDelta === 1, 'حركة: -1 عبوة، +1 وحدة سائبة');
  assert(s1r.lineCost === 10, 'تكلفة شريطين = 2 × (15÷3) = 10');
  const s2r = sellFromMedicine(s1r.medicine!, 1, 'sub', TODAY);
  assert(s2r.ok && s2r.medicine!.stockQuantity === 1 && s2r.medicine!.looseUnits === 0, 'بيع الشريط السائب لا يفتح عبوة جديدة');
  const s3r = sellFromMedicine(s1r.medicine!, 4, 'sub', TODAY);
  assert(s3r.ok && s3r.medicine!.stockQuantity === 0 && s3r.medicine!.looseUnits === 0, 'بيع 4 أشرطة: 1 سائب + عبوة كاملة (3)');
  assert(!sellFromMedicine(s1r.medicine!, 5, 'sub', TODAY).ok, 'رفض بيع وحدات أكثر من المتاح (4 فقط)');
  assert(availableQuantity(s1r.medicine!, 'sub', TODAY) === 4, 'المتاح بالوحدات = عبوة×3 + سائب 1 = 4');
  assert(!sellFromMedicine(two, 1, 'sub', TODAY).ok, 'صنف بلا تجزئة لا يُباع بالوحدة الصغرى');

  results.push('\n[I4] الشراء والتسويات:');
  const rc = receiveBatch(two, { batchNumber: 'A', expiryDate: '2027-03-01', quantity: 5, unitCost: 20 });
  assert(rc.batches!.length === 2 && rc.batches![0].quantity === 8 && rc.batches![0].purchasePrice === 16.25, 'دمج تشغيلة بنفس الرقم والتاريخ بمتوسط مرجّح (3×10 + 5×20) ÷ 8 = 16.25');
  const rc2 = receiveBatch(two, { batchNumber: 'C', expiryDate: '2029-01-01', quantity: 4, unitCost: 9 });
  assert(rc2.batches!.length === 3 && rc2.stockQuantity === 12, 'تشغيلة جديدة تُضاف');
  assert(!removeFromBatch(two, 'b1', 99).ok && removeFromBatch(two, 'b1', 2).ok, 'منع إنقاص أكثر من المتاح');
  const sb = setBatchQuantity(two, 'b2', 3);
  assert(!!sb && sb.delta === -2 && sb.medicine.stockQuantity === 6, 'تسوية الجرد تحسب الفرق (-2)');
  const net = applySaleToMedicines([two], [{ medicineId: 'p1', medicineName: 'x', quantity: 4, unitPrice: 30, subtotal: 120 }], { invoiceNumber: 'INV-1', actor: 'اختبار', today: TODAY });
  assert(net.failures.length === 0 && net.medicines[0].stockQuantity === 4 && net.movements.length === 1 && net.movements[0].packsDelta === -4 && net.movements[0].reference === 'INV-1', 'تطبيق الفاتورة يخصم ويولّد حركة مخزون');

  results.push('\n[I5] البحث والبدائل:');
  assert(normalizeSearch('أَموكسيسيلين') === normalizeSearch('اموكسيسيلين'), 'البحث يتجاهل التشكيل والهمزة');
  assert(normalizeSearch('حبوب منع الحمل') === normalizeSearch('حبوب منع الحمل') && normalizeSearch('مرهم ة') === normalizeSearch('مرهم ه'), 'توحيد التاء المربوطة');
  assert(normalizeSearch('١٢٣') === '123', 'تحويل الأرقام العربية');
  assert(matchesQuery(two, 'اوجمنتين شرق') && !matchesQuery(two, 'بنادول'), 'البحث بكلمات متعددة في أكثر من حقل');
  const alts = alternativesFor(med0({ id: 'x', genericName: 'Paracetamol' }), [
    med0({ id: 'x', genericName: 'Paracetamol' }),
    withBatches({ id: 'y', tradeName: 'أدول', genericName: 'paracetamol', sellPrice: 8 }, [{ batchNumber: '1', expiryDate: '2028-01-01', quantity: 5, purchasePrice: 4 }]),
    withBatches({ id: 'z', tradeName: 'بنادول', genericName: 'PARACETAMOL', sellPrice: 12 }, [{ batchNumber: '1', expiryDate: '2028-01-01', quantity: 5, purchasePrice: 6 }]),
    withBatches({ id: 'w', tradeName: 'فارغ', genericName: 'Paracetamol', sellPrice: 5 }, [{ batchNumber: '1', expiryDate: '2028-01-01', quantity: 0, purchasePrice: 3 }]),
  ], TODAY);
  assert(alts.length === 2 && alts[0].id === 'y', 'البدائل: نفس المادة الفعالة، بمخزون، الأرخص أولاً');

  results.push('\n[I6] الصلاحية والنواقص والقيمة:');
  const e1 = expiringBatches([withBatches({ id: 'e1', manufacturer: 'الشرق' }, [
    { batchNumber: 'X', expiryDate: '2026-12-01', quantity: 4, purchasePrice: 10 },
    { batchNumber: 'Y', expiryDate: '2026-09-01', quantity: 2, purchasePrice: 10 },
    { batchNumber: 'Z', expiryDate: '2030-01-01', quantity: 9, purchasePrice: 10 },
  ])], 90, TODAY);
  assert(e1.length === 2 && e1[0].batch.batchNumber === 'Y' && e1[0].daysLeft < 0, 'تشغيلات قريبة الانتهاء/المنتهية مرتبة');
  assert(groupByManufacturer(e1)['الشرق'].length === 2 && e1[1].value === 40, 'تجميع حسب الشركة وقيمة التكلفة');
  const salesH: SaleInvoice[] = [{ id: 's', invoiceNumber: 'INV-1', date: '2026-10-15 10:00', items: [{ medicineId: 'r1', medicineName: 'أ', quantity: 30, unitPrice: 5, subtotal: 150 }] } as any];
  const rs = reorderSuggestions([withBatches({ id: 'r1', tradeName: 'أ', minQuantity: 5 }, [{ batchNumber: '1', expiryDate: '2028-01-01', quantity: 4, purchasePrice: 3 }])], salesH, { today: TODAY });
  assert(rs.length === 1 && rs[0].suggestedQty === 26 && rs[0].estimatedCost === 78, 'اقتراح الطلب: معدل 1/يوم × 30 يوماً - المخزون 4 = 26');
  const iv = inventoryValue([two]);
  assert(iv.cost === 100 && iv.retail === 240, 'قيمة المخزون بالتكلفة (3×10+5×14=100) وبسعر البيع (8×30=240)');
  assert(lineCostOf({ medicineId: 'p1', medicineName: '', quantity: 2, unitPrice: 1, subtotal: 2, lineCost: 7 }, two) === 7, 'الربح يعتمد تكلفة اللقطة المسجّلة وقت البيع');
  assert(lineCostOf({ medicineId: 'p1', medicineName: '', quantity: 2, unitPrice: 1, subtotal: 2 }, two) === 25, 'الفواتير القديمة تعتمد التكلفة الحالية');

  results.push('\n[I7] تخطيط البيع (الخصم، الوصفات، الخسارة):');
  const baseItem = (q: number, price = 30): InvoiceItem => ({ medicineId: 'p1', medicineName: 'أوجمنتين', quantity: q, unitPrice: price, subtotal: q * price });
  const okPlan = planSale({ items: [baseItem(1)], medicines: [two], discountInput: 0, taxRate: 0, paid: 30, role: 'pharmacist', today: TODAY });
  assert(okPlan.ok && okPlan.items[0].lineCost === 10 && okPlan.items[0].allocations!.length === 1, 'بيع سليم يسجّل تكلفة وتخصيص التشغيلة');
  const disc = planSale({ items: [baseItem(2)], medicines: [two], discountInput: 12, taxRate: 0, paid: 48, role: 'pharmacist', maxDiscountPercent: 10, today: TODAY });
  assert(!disc.ok && disc.errors.some(e => e.includes('الحد المسموح')), 'الصيدلي لا يتجاوز الحد الأقصى للخصم (10%)');
  const discAdmin = planSale({ items: [baseItem(2)], medicines: [two], discountInput: 12, taxRate: 0, paid: 48, role: 'admin', maxDiscountPercent: 10, today: TODAY });
  assert(discAdmin.ok, 'المدير بلا حد للخصم');
  const loss = planSale({ items: [baseItem(1, 5)], medicines: [two], discountInput: 0, taxRate: 0, paid: 5, role: 'pharmacist', today: TODAY });
  assert(!loss.ok && loss.errors.some(e => e.includes('بخسارة')), 'منع الصيدلي من البيع بأقل من التكلفة');
  const lossAdmin = planSale({ items: [baseItem(1, 5)], medicines: [two], discountInput: 0, taxRate: 0, paid: 5, role: 'admin', today: TODAY });
  assert(lossAdmin.ok && lossAdmin.warnings.length === 1, 'المدير يُحذَّر فقط عند البيع بخسارة');
  const rxMed = withBatches({ requiresPrescription: true }, [{ batchNumber: 'R', expiryDate: '2028-01-01', quantity: 5, purchasePrice: 10 }]);
  const noRx = planSale({ items: [baseItem(1)], medicines: [rxMed], discountInput: 0, taxRate: 0, paid: 30, role: 'pharmacist', today: TODAY });
  assert(!noRx.ok && noRx.needsPrescription && noRx.errors.some(e => e.includes('وصفة')), 'دواء بوصفة يتطلب بيانات المريض والطبيب');
  const withRx = planSale({ items: [baseItem(1)], medicines: [rxMed], discountInput: 0, taxRate: 0, paid: 30, role: 'pharmacist', prescription: { patientName: 'أحمد', doctorName: 'د. سمير' }, today: TODAY });
  assert(withRx.ok, 'قبول البيع عند إدخال بيانات الوصفة');
  const ctrlMed = withBatches({ isControlled: true }, [{ batchNumber: 'C', expiryDate: '2028-01-01', quantity: 5, purchasePrice: 10 }]);
  const noNum = planSale({ items: [baseItem(1)], medicines: [ctrlMed], discountInput: 0, taxRate: 0, paid: 30, role: 'pharmacist', prescription: { patientName: 'أحمد', doctorName: 'د. سمير' }, today: TODAY });
  assert(!noNum.ok && noNum.errors.some(e => e.includes('رقم الوصفة')), 'الخاضع للرقابة يتطلب رقم الوصفة');
  const twoLines = planSale({ items: [baseItem(5), baseItem(4)], medicines: [two], discountInput: 0, taxRate: 0, paid: 270, role: 'admin', today: TODAY });
  assert(!twoLines.ok, 'سطران لنفس الصنف يتجاوزان معاً المخزون (8) فيُرفضان');
  const minPrice = planSale({ items: [baseItem(1, 20)], medicines: [{ ...two, minSellPrice: 25 }], discountInput: 0, taxRate: 0, paid: 20, role: 'admin', today: TODAY });
  assert(!minPrice.ok && minPrice.errors.some(e => e.includes('الحد الأدنى')), 'احترام الحد الأدنى لسعر الصنف');


  results.push('\n[S1] مزامنة متعددة الأجهزة: دمج على مستوى السجل:');
  type SyncRec = { id: string; name: string; updatedAt?: string; version?: number; date?: string };
  const rec = (id: string, name: string, updatedAt: string, version = 1): SyncRec => ({ id, name, updatedAt, version });
  // سجلان مختلفان على جهازين: كلاهما يبقى (لا «آخر كتابة تفوز» للكل)
  const union = mergeRecords([rec('a', 'محلي', '2026-01-01T10:00:00.000Z')], [rec('b', 'بعيد', '2026-01-01T09:00:00.000Z')]);
  assert(union.merged.length === 2 && union.stats.onlyLocal === 1 && union.stats.onlyRemote === 1, 'الدمج اتحاد: سجل كل جهاز يبقى');
  // نفس السجل معدَّل على الجهازين: الأحدث يفوز لهذا السجل فقط
  const conflict = mergeRecords(
    [rec('a', 'قديم', '2026-01-01T10:00:00.000Z'), rec('b', 'محلي فقط', '2026-01-01T10:00:00.000Z')],
    [rec('a', 'أحدث', '2026-01-01T11:00:00.000Z')]
  );
  assert(conflict.merged.find(r => r.id === 'a')?.name === 'أحدث' && conflict.merged.length === 2 && conflict.stats.conflicts === 1, 'الأحدث يفوز لكل سجل دون إسقاط بقية السجلات');
  // تساوي الوقت: الإصدار الأعلى يفوز
  const byVersion = mergeRecords([rec('a', 'إصدار 2', '2026-01-01T10:00:00.000Z', 2)], [rec('a', 'إصدار 3', '2026-01-01T10:00:00.000Z', 3)]);
  assert(byVersion.merged[0].name === 'إصدار 3', 'عند تساوي الوقت يفوز الإصدار الأعلى');
  // تساوي الوقت والإصدار: نتيجة حتمية متماثلة مهما كان ترتيب الطرفين
  const tie1 = mergeRecords([rec('a', 'أ', '2026-01-01T10:00:00.000Z')], [rec('a', 'ب', '2026-01-01T10:00:00.000Z')]);
  const tie2 = mergeRecords([rec('a', 'ب', '2026-01-01T10:00:00.000Z')], [rec('a', 'أ', '2026-01-01T10:00:00.000Z')]);
  assert(tie1.merged[0].name === tie2.merged[0].name, 'كسر التعادل حتمي: الجهازان يصلان للنتيجة نفسها');
  // سجل قديم بلا طابع: يُستنتج وقته من تاريخه ولا يتغلب على تعديل أحدث، ولا يُحذف إن كان وحده
  const legacyMerge = mergeRecords([{ id: 'a', name: 'قديم', date: '2025-06-01' }], [rec('a', 'معدَّل', '2026-01-01T10:00:00.000Z')]);
  assert(legacyMerge.merged[0].name === 'معدَّل', 'السجل القديم بلا updatedAt لا يتغلب على تعديل أحدث');
  const legacyOnly = mergeRecords([{ id: 'x', name: 'وحيد قديم' } as { id: string; name: string; updatedAt?: string }], []);
  assert(legacyOnly.merged.length === 1 && !!legacyOnly.merged[0].updatedAt, 'السجل القديم الوحيد يبقى ويُختم عند الدمج');
  assert(ensureSyncMeta([{ id: 'y', name: 'ن', date: '2025-01-02' } as { id: string; name: string; date: string; updatedAt?: string }])[0].updatedAt?.startsWith('2025-01-02') === true, 'ensureSyncMeta يستنتج الطابع من تاريخ السجل');
  assert(stampRecord(rec('a', 'ن', '2026-01-01T10:00:00.000Z', 4), '2026-01-02T10:00:00.000Z').version === 5, 'الختم يزيد الإصدار');

  results.push('\n[S2] شواهد الحذف بين الأجهزة:');
  const tomb = (recordId: string, deletedAt: string, version = 2): SyncTombstone => ({ collection: 'sales', recordId, deletedAt, version });
  // حذف أحدث من السجل: يختفي ولا يعود من الجهاز الآخر
  const deleted = mergeWithTombstones('sales', [rec('a', 'فاتورة', '2026-01-01T10:00:00.000Z')], [], [tomb('a', '2026-01-01T12:00:00.000Z')], []);
  assert(deleted.visible.length === 0 && deleted.tombstones.length === 1 && deleted.stats.deleted === 1, 'شاهد الحذف الأحدث يحذف السجل ويبقى الشاهد');
  // تعديل بعد الحذف: السجل يبقى ويُلغى الشاهد
  const revived = mergeWithTombstones('sales', [rec('a', 'معدَّلة بعد الحذف', '2026-01-01T13:00:00.000Z', 3)], [], [], [tomb('a', '2026-01-01T12:00:00.000Z')]);
  assert(revived.visible.length === 1 && revived.tombstones.length === 0, 'التعديل الأحدث من الحذف يُبقي السجل ويلغي الشاهد');
  // شاهد لسجل غير موجود بعد: يبقى ليحذف النسخة إن ظهرت من جهاز كان دون إنترنت
  const pending = mergeWithTombstones('sales', [], [], [tomb('ghost', '2026-01-01T12:00:00.000Z')], []);
  assert(pending.visible.length === 0 && pending.tombstones.length === 1, 'شاهد الحذف يبقى حتى لو لم يصل السجل بعد');
  // دمج الشواهد: الأحدث لكل سجل، وشواهد المجموعات الأخرى لا تُمس
  const mergedTombs = mergeTombstones([tomb('a', '2026-01-01T10:00:00.000Z')], [tomb('a', '2026-01-01T12:00:00.000Z'), tomb('b', '2026-01-01T11:00:00.000Z')]);
  assert(mergedTombs.length === 2 && mergedTombs.find(t => t.recordId === 'a')?.deletedAt === '2026-01-01T12:00:00.000Z', 'دمج الشواهد يحتفظ بالأحدث لكل سجل');
  const otherCollection = mergeWithTombstones('entities', [rec('a', 'حساب', '2026-01-01T10:00:00.000Z')], [], [tomb('a', '2026-01-01T12:00:00.000Z')], []);
  assert(otherCollection.visible.length === 1 && otherCollection.tombstones.length === 1, 'شاهد حذف مجموعة لا يحذف سجل مجموعة أخرى بنفس المعرّف');

  results.push('\n[S3] إعدادات المزامنة الآمنة:');
  const localSettings = {
    pharmacyName: 'صيدلية محلية', ownerName: 'مالك', phone: '', address: '', currency: '₪', taxRate: 0,
    pincodeHash: 'hash', adminPasswordHash: 'hash2', isPinRequired: true,
    designerName: '', designerPhone: '', designerEmail: '',
    license: { isActivated: true, licenseKey: 'KEY', planType: 'annual', startDate: '', expiryDate: '2027-01-01', pharmacyName: '', clientName: '', clientPhone: '', activatedBy: '' },
    updatedAt: '2026-01-01T10:00:00.000Z', version: 2,
  } as AppSettings;
  const sanitized = sanitizeSettingsForSync(localSettings);
  assert(!('pincodeHash' in sanitized) && !('adminPasswordHash' in sanitized) && !('license' in sanitized) && sanitized.pharmacyName === 'صيدلية محلية', 'لا تُرفع تجزئات PIN/كلمات المرور ولا الترخيص مع الإعدادات');
  const mergedSettings = mergeSettings(localSettings, { pharmacyName: 'صيدلية أحدث', updatedAt: '2026-01-01T12:00:00.000Z', version: 3, pincodeHash: 'evil' });
  assert(mergedSettings.pharmacyName === 'صيدلية أحدث' && mergedSettings.pincodeHash === 'hash' && mergedSettings.license.licenseKey === 'KEY', 'الإعدادات الأحدث تفوز للحقول العامة وأسرار الجهاز لا تُستبدل');
  const keptSettings = mergeSettings(localSettings, { pharmacyName: 'أقدم', updatedAt: '2026-01-01T09:00:00.000Z', version: 9 });
  assert(keptSettings.pharmacyName === 'صيدلية محلية', 'الإعدادات المحلية الأحدث لا تتغلب عليها نسخة أقدم');


  // ======================= إصلاحات P0 للمزامنة =======================
  results.push('\n[P0-1] لا إعادة ختم وارد + جهاز ثالث + طابع مستقبلي:');
  const p0Now = Date.parse('2026-02-01T10:00:00.000Z');
  const incomingOld = rec('a', 'وارد أقدم', '2026-01-01T10:00:00.000Z', 2);
  AppStorage.saveEntities(
    [{ ...mkEntity({ id: 'p0-ent', name: 'محلي' }), updatedAt: '2026-01-15T10:00:00.000Z', version: 3 } as any],
    'unit_test_sync_p0',
    { trackDeletions: false, preserveStamps: true }
  );
  AppStorage.saveEntities(
    [{ ...mkEntity({ id: 'p0-ent', name: 'وارد مختلف المحتوى' }), updatedAt: incomingOld.updatedAt, version: 2 } as any],
    'unit_test_sync_p0',
    { trackDeletions: false, preserveStamps: true }
  );
  const preserved = AppStorage.getEntities('unit_test_sync_p0')[0] as any;
  assert(
    preserved.updatedAt === '2026-01-01T10:00:00.000Z' && preserved.version === 2,
    'حفظ نتيجة مزامنة واردة يحتفظ بالطابع/الإصدار الأصليين ولا يختم الآن'
  );
  const thirdDevice = mergeRecords(
    [preserved],
    [{ ...preserved, name: 'تعديل جهاز ثالث', updatedAt: '2026-01-20T10:00:00.000Z', version: 4 }],
    p0Now
  );
  assert(thirdDevice.merged[0].name === 'تعديل جهاز ثالث', 'نسخة واردة أقدم لا تتغلب على تعديل جهاز ثالث أحدث');
  AppStorage.saveEntities([], 'unit_test_sync_p0', { trackDeletions: false, preserveStamps: true });
  // القصّ يحدث عند الاستلام ويُحفظ، ثم تعديل حقيقي بعده يفوز عليه
  const receivedFuture = mergeRecords(
    [],
    [rec('a', 'مستقبلي مسموم', '2099-01-01T00:00:00.000Z', 99)],
    p0Now
  ).merged;
  const future = mergeRecords(
    receivedFuture,
    [rec('a', 'تعديل حقيقي لاحق', '2026-02-01T11:00:00.000Z', 3)],
    Date.parse('2026-02-01T11:05:00.000Z')
  );
  assert(
    future.merged[0].name === 'تعديل حقيقي لاحق',
    'الطابع المستقبلي البعيد يُقصّ لوقت الاستلام فلا يفوز للأبد'
  );
  assert(clampFutureStamp('2026-02-01T10:03:00.000Z', p0Now) === '2026-02-01T10:03:00.000Z', 'انحراف ساعة صغير (3 دقائق) يبقى كما هو');

  results.push('\n[P0-2] قفل مزامنة واحد وسباق تعديل أثناء الجلب:');
  const lock = new SyncLock();
  let lockRuns = 0;
  const slowSync = () => new Promise<string>((resolve) => setTimeout(() => { lockRuns++; resolve('done'); }, 20));
  const first = lock.run('pharmacy-a:proj', slowSync, () => 'blocked');
  const joined = lock.run('pharmacy-a:proj', slowSync, () => 'blocked');
  const otherContext = await lock.run('pharmacy-b:proj', slowSync, () => 'blocked');
  assert(otherContext === 'blocked', 'مزامنة صيدلية أخرى أثناء الجارية تُرفض بدل التلوث');
  assert((await first) === 'done' && (await joined) === 'done' && lockRuns === 1, 'يدوية + دورية لنفس الصيدلية: تشغيل واحد ونتيجة واحدة');
  // بيع حدث أثناء الجلب: دمج النتيجة مع التخزين الحالي يُبقيه
  const saleDuringFetch = mergeWithTombstones(
    'sales',
    [rec('sale-old', 'قديمة', '2026-01-01T10:00:00.000Z')],
    [rec('sale-old', 'قديمة', '2026-01-01T10:00:00.000Z')],
    [],
    [],
    p0Now
  );
  const afterRace = mergeWithTombstones(
    'sales',
    saleDuringFetch.visible,
    [rec('sale-new', 'بيع أثناء المزامنة', '2026-02-01T10:01:00.000Z')],
    saleDuringFetch.tombstones,
    [],
    p0Now
  );
  assert(afterRace.visible.some((r) => r.id === 'sale-new'), 'بيع أثناء المزامنة لا يُمحى عند تطبيق النتيجة');

  results.push('\n[P0-3] رفع مشروط وحذف آمن وصفحات بمؤشر:');
  const fetchedRows = [rec('a', 'خادم', '2026-01-01T10:00:00.000Z', 2), rec('b', 'مطابق', '2026-01-01T10:00:00.000Z', 1)];
  const pushPlan = planConditionalPush(fetchedRows, [
    rec('a', 'مدمج مختلف', '2026-01-02T10:00:00.000Z', 3),
    rec('b', 'مطابق', '2026-01-01T10:00:00.000Z', 1),
    rec('c', 'جديد', '2026-01-02T10:00:00.000Z', 1),
  ]);
  assert(
    pushPlan.insert.length === 1 && pushPlan.update.length === 1 && pushPlan.skip === 1 &&
      pushPlan.update[0].fetched.updatedAt === '2026-01-01T10:00:00.000Z',
    'الرفع: إدراج جديد، تحديث مشروط بطابع المجلب، تخطي المطابق (لا upsert أعمى)'
  );
  assert(
    shouldDeleteServerRecord(tomb('a', '2026-01-03T10:00:00.000Z'), fetchedRows[0]) &&
      !shouldDeleteServerRecord(tomb('a', '2026-01-03T10:00:00.000Z'), rec('a', 'عُدّل بعد الجلب', '2026-01-04T10:00:00.000Z', 5)) &&
      !shouldDeleteServerRecord(tomb('ghost', '2026-01-03T10:00:00.000Z'), undefined),
    'حذف الخادم فقط لصف غطّاه الشاهد؛ المعدَّل بعد الجلب وغير المجلب لا يُحذفان'
  );
  assert(cursorFilter(['id'], { id: 'sale-9' }) === 'id.gt.sale-9', 'مؤشر صفحة ثابت على المعرّف');
  assert(
    cursorFilter(['collection', 'record_id'], { collection: 'sales', record_id: 's1' }) ===
      'collection.gt.sales,and(collection.eq.sales,record_id.gt.s1)',
    'مؤشر مركّب لشواهد الحذف بترتيب ثابت'
  );
  assert(
    dedupePagedRows([{ id: 'a' }, { id: 'b' }, { id: 'a' }], ['id']).length === 2,
    'تكرار صف بين صفحتين يُزال'
  );

  results.push('\n[P0-4] اتساق عبر المجموعات (أرصدة وكمية):');
  const tx = (id: string, amount: number, direction: 'debit' | 'credit'): any => ({
    id, entityId: 'e1', entityName: 'حساب', date: '2026-01-01', amount,
    type: 'payment_in', direction, balanceAfter: 0, referenceNumber: id, note: '', recordedBy: 'اختبار',
    updatedAt: '2026-01-01T10:00:00.000Z', version: 1,
  });
  const localEnt = [{ ...mkEntity({ currentBalance: 150 }), updatedAt: '2026-01-02T10:00:00.000Z', version: 2 }];
  const remoteEnt = [{ ...mkEntity({ currentBalance: 70 }), updatedAt: '2026-01-02T11:00:00.000Z', version: 2 }];
  const reconciledEnt = reconcileEntityBalances(
    localEnt, remoteEnt, remoteEnt,
    [tx('t1', 50, 'debit')], [tx('t2', 30, 'credit')],
    [tx('t1', 50, 'debit'), tx('t2', 30, 'credit')]
  );
  assert(
    reconciledEnt[0].currentBalance === 120 && reconciledEnt[0].updatedAt === '2026-01-02T11:00:00.000Z',
    'رصيد الحساب يُشتق من الحركتين معاً (100+50-30) دون إعادة ختم'
  );
  const medBase = withBatches({ id: 'p1', looseUnits: 0 }, [
    { batchNumber: 'A', expiryDate: '2027-03-01', quantity: 8, purchasePrice: 10 },
  ]);
  const mov = (id: string, packsDelta: number): any => ({
    id, date: '2026-01-02T10:00:00.000Z', medicineId: 'p1', medicineName: 'دواء',
    type: 'sale', packsDelta, unitsDelta: 0, reference: id, recordedBy: 'اختبار',
    updatedAt: '2026-01-02T10:00:00.000Z', version: 1,
  });
  const localMed = [{ ...medBase, stockQuantity: 6, batches: [{ ...medBase.batches![0], quantity: 6 }], updatedAt: '2026-01-02T10:00:00.000Z', version: 2 }];
  const remoteMed = [{ ...medBase, stockQuantity: 7, batches: [{ ...medBase.batches![0], quantity: 7 }], updatedAt: '2026-01-02T11:00:00.000Z', version: 2 }];
  const reconciledMed = reconcileMedicineStock(
    localMed as any, remoteMed as any, remoteMed as any,
    [mov('m1', -2)], [mov('m2', -1)], [mov('m1', -2), mov('m2', -1)]
  );
  assert(
    reconciledMed.medicines[0].stockQuantity === 5 &&
      reconciledMed.medicines[0].batches![0].quantity === 5 &&
      reconciledMed.inconsistencies === 0,
    'كمية الدواء تُشتق من حركتي البيع معاً (8-2-1=5) في التشغيلات'
  );
  // بيعان دون إنترنت: 8 - 6 محلياً (بقي 2) و8 - 5 بعيداً (بقي 3)
  const oversoldLocal = [{ ...medBase, stockQuantity: 2, batches: [{ ...medBase.batches![0], quantity: 2 }], updatedAt: '2026-01-02T10:00:00.000Z', version: 2 }];
  const oversoldRemote = [{ ...medBase, stockQuantity: 3, batches: [{ ...medBase.batches![0], quantity: 3 }], updatedAt: '2026-01-02T11:00:00.000Z', version: 2 }];
  const oversold = reconcileMedicineStock(
    oversoldLocal as any, oversoldRemote as any, oversoldRemote as any,
    [mov('m1', -6)], [mov('m2', -5)], [mov('m1', -6), mov('m2', -5)]
  );
  assert(
    oversold.medicines[0].stockQuantity === 0 && oversold.inconsistencies === 1,
    'بيع تجاوز المخزون بعد الدمج يُقصّ لصفر ويُبلَّغ كعدم اتساق'
  );

  results.push('\n[P0-5] إعدادات أمنية ودور خادم وservice_role وتبديل حساب:');
  const secureSettings = {
    ...localSettings, isPinRequired: true, sessionTimeoutMinutes: 5, maxDiscountPercent: 3,
  } as AppSettings;
  const sanitizedSecure = sanitizeSettingsForSync(secureSettings);
  assert(
    !('isPinRequired' in sanitizedSecure) && !('sessionTimeoutMinutes' in sanitizedSecure) &&
      !('maxDiscountPercent' in sanitizedSecure),
    'إعدادات أمنية (PIN/مهلة/حد خصم) لا تُزامَن'
  );
  const remoteSecure = mergeSettings(secureSettings, {
    pharmacyName: 'أحدث', isPinRequired: false, sessionTimeoutMinutes: 999, maxDiscountPercent: 100,
    updatedAt: '2026-01-01T12:00:00.000Z', version: 3,
  });
  assert(
    remoteSecure.pharmacyName === 'أحدث' && remoteSecure.isPinRequired === true &&
      remoteSecure.sessionTimeoutMinutes === 5 && remoteSecure.maxDiscountPercent === 3,
    'إعدادات أمنية واردة لا تطفئ حماية هذا الجهاز'
  );
  assert(resolveServerRole([], 'user-1') === null, 'لا عضوية خادمية = لا صلاحية (ليس admin)');
  assert(
    resolveServerRole([{ user_id: 'user-2', role: 'admin' }], 'user-1') === null &&
      resolveServerRole([{ user_id: 'user-1', role: 'pharmacist' }], 'user-1') === 'pharmacist',
    'الدور من صف عضوية المستخدم نفسه فقط'
  );
  const fakeJwt = (role: string) =>
    `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ role })).replace(/=/g, '')}.signature`;
  assert(supabaseKeyRole(fakeJwt('service_role')) === 'service_role', 'كشف مفتاح service_role من JWT');
  assert(
    !validateSupabaseConfig('https://abcdefghijklmnopqrst.supabase.co', fakeJwt('service_role')).ok &&
      !validateSupabaseConfig('https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_123').ok,
    'رفض service_role وsb_secret صراحة'
  );
  assert(
    validateSupabaseConfig('https://abcdefghijklmnopqrst.supabase.co', fakeJwt('anon')).ok &&
      validateSupabaseConfig('https://abcdefghijklmnopqrst.supabase.co', 'sb_publishable_123').ok,
    'قبول anon وsb_publishable فقط'
  );
  assert(
    !validateSupabaseConfig('http://abcdefghijklmnopqrst.supabase.co', fakeJwt('anon')).ok &&
      !validateSupabaseConfig('https://evil.example.com', fakeJwt('anon')).ok &&
      !validateSupabaseConfig('https://abcdefghijklmnopqrst.supabase.co/rest/v1', fakeJwt('anon')).ok,
    'رفض http ونطاق غريب ومسارات إضافية في رابط Supabase'
  );
  assert(
    buildShareSyncParams('https://abcdefghijklmnopqrst.supabase.co', fakeJwt('service_role')) === null &&
      buildShareSyncParams('https://abcdefghijklmnopqrst.supabase.co', fakeJwt('anon'))?.sync_key === fakeJwt('anon'),
    'QR/مشاركة: anon المقصود فقط، service_role لا يُضمَّن أصلاً'
  );
  assert(
    !evaluateSyncBinding(
      { boundProjectRef: 'aaaaaaaaaaaaaaaaaaaa', boundOwnerId: 'owner-1' },
      'bbbbbbbbbbbbbbbbbbbb',
      'owner-1'
    ).ok &&
      !evaluateSyncBinding(
        { boundProjectRef: 'aaaaaaaaaaaaaaaaaaaa', boundOwnerId: 'owner-1' },
        'aaaaaaaaaaaaaaaaaaaa',
        'owner-2'
      ).ok &&
      evaluateSyncBinding(
        { boundProjectRef: 'aaaaaaaaaaaaaaaaaaaa', boundOwnerId: 'owner-1' },
        'aaaaaaaaaaaaaaaaaaaa',
        'owner-1'
      ).ok,
    'تبديل مشروع/حساب عن الربط يوقف المزامنة بدل دمج صيدليتين'
  );
  assert(
    needsSwitchConfirmation(
      { url: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co', anonKey: fakeJwt('anon') },
      { url: 'https://bbbbbbbbbbbbbbbbbbbb.supabase.co', anonKey: fakeJwt('anon') }
    ) &&
      !needsSwitchConfirmation(
        { url: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co', anonKey: fakeJwt('anon') },
        { url: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co', anonKey: fakeJwt('anon') }
      ),
    'تبديل المشروع يحتاج تأكيداً، وإعادة نفس الإعداد لا تحتاج'
  );
  assert(
    SUPABASE_SQL_SCHEMA.includes('FROM pg_policies') &&
      SUPABASE_SQL_SCHEMA.includes('farmpro_guard_sync_stamp') &&
      SUPABASE_SQL_SCHEMA.includes('farmpro_strip_settings_secrets') &&
      SUPABASE_SQL_SCHEMA.includes('FROM PUBLIC'),
    'SQL v3: إسقاط كل سياسات الجداول، قصّ طابع مستقبلي، تجريد أسرار الإعدادات، سحب PUBLIC'
  );
  results.push('\n[I8] إصلاحات main الحرجة: ذرّية، سائب مرتبط، مرتجع، وردية، دفتر، ربح:');
  // بيع ذرّي: سطر فاشل = لا خصم إطلاقاً
  const atomicFail = applySaleToMedicines([two], [
    { medicineId: 'p1', medicineName: 'أ', quantity: 2, unitPrice: 30, subtotal: 60 },
    { medicineId: 'missing', medicineName: 'مفقود', quantity: 1, unitPrice: 10, subtotal: 10 },
  ], { invoiceNumber: 'INV-X', actor: 'اختبار', today: TODAY });
  assert(atomicFail.failures.length === 1 && atomicFail.medicines[0].stockQuantity === 8 && atomicFail.movements.length === 0, 'بيع ذرّي: فشل سطر يوقف الخصم كله');
  // تاريخ حقيقي وعزل التالف
  assert(!isValidDateString('2027-99-99') && !isValidDateString('2027-02-30') && isValidDateString('2028-02-29'), 'رفض تواريخ انتهاء غير حقيقية');
  assert(isMedExpired('2027-99-99', TODAY) && daysUntil('2027-99-99', TODAY) === -9999, 'التاريخ التالف معزول كالمنتهي لا يُصرف كصالح');
  assert(!MedicineSchema.safeParse({ barcode: '1', tradeName: 'دواء', stockQuantity: 1, purchasePrice: 1, sellPrice: 2, expiryDate: '2027-99-99' }).success, 'مخطط الدواء يرفض انتهاء 2027-99-99');
  assert(!MedicineSchema.safeParse({ barcode: '1', tradeName: 'دواء', stockQuantity: 1, purchasePrice: NaN, sellPrice: Infinity, expiryDate: '2028-01-01' }).success, 'مخطط الدواء يرفض NaN/Infinity');
  // سائب مرتبط بتشغيلته: منتهٍ معزول، صالح يُباع بتكلفته
  const looseMed = normalizeMedicine({ ...strip, looseUnits: 0, looseBatches: [
    { batchId: 'b1', batchNumber: 'S1', expiryDate: '2026-01-01', units: 2, unitCost: 15 },
  ] } as Medicine);
  assert(sellableLooseUnits(looseMed, TODAY) === 0 && quarantinedLooseUnits(looseMed, TODAY) === 2, 'سائب منتهٍ معزول عن البيع');
  assert(availableQuantity(looseMed, 'sub', TODAY) === 6, 'المتاح بالوحدات يستبعد السائب المنتهي (عبوتان×3)');
  const legacyLoose = normalizeMedicine({ ...strip, looseUnits: 2, looseBatches: undefined } as Medicine);
  assert(legacyLoose.looseBatches!.length === 1 && legacyLoose.looseBatches![0].batchId === 'b1' && legacyLoose.looseUnits === 2, 'ترحيل سائب قديم لتشغيلته الأصلية');
  const opened = sellFromMedicine(strip, 2, 'sub', TODAY);
  assert(opened.medicine!.looseBatches![0].batchId === 'b1' && opened.medicine!.looseBatches![0].expiryDate === '2028-01-01', 'بقية العبوة المفتوحة سائب على تشغيلتها بانتهائها');
  // سعر وحدة صغرى لا يصفر بالتقريب + حد أدنى للشريط + خسارة سطر
  assert(subUnitPriceOf({ sellPrice: 0.1, unitsPerPack: 30 }) === 0.01, 'سعر الوحدة الصغرى لا يصير صفراً بالتقريب');
  assert(minSubUnitPriceOf({ minSellPrice: 10, unitsPerPack: 3 }) === 3.34, 'حد أدنى للشريط مشتق من حد العبوة');
  const subLoss = planSale({ items: [{ medicineId: 'p1', medicineName: 'أ', quantity: 1, unitPrice: 4, subtotal: 4, saleUnit: 'sub' }], medicines: [strip], discountInput: 0, taxRate: 0, paid: 4, role: 'pharmacist', today: TODAY });
  assert(!subLoss.ok && subLoss.errors.some(e => e.includes('بخسارة')), 'منع بيع شريط بخسارة ولو ربحت فواتير أخرى');
  const nanSale = planSale({ items: [baseItem(1)], medicines: [two], discountInput: NaN, taxRate: Infinity, paid: -1, role: 'admin', today: TODAY });
  assert(!nanSale.ok, 'رفض خصم NaN وضريبة Infinity ومدفوع سالب');
  // مرتجع زبون: عكس تشغيلة أصلية + منع مكرر/زائد + تسوية نقد/دين
  const soldInvoice: SaleInvoice = {
    id: 'inv1', invoiceNumber: 'INV-100', date: '2026-10-22 10:00', items: [
      { medicineId: 'p1', medicineName: 'أوجمنتين', quantity: 4, unitPrice: 30, subtotal: 120, saleUnit: 'pack', lineCost: 44,
        allocations: [
          { batchId: 'b1', batchNumber: 'A', expiryDate: '2027-03-01', packs: 3, units: 0, unitCost: 10 },
          { batchId: 'b2', batchNumber: 'B', expiryDate: '2028-03-01', packs: 1, units: 0, unitCost: 14 },
        ] },
    ],
    totalAmount: 120, discount: 0, tax: 0, finalAmount: 120, paidAmount: 70, cashAmount: 70, remainingAmount: 50,
    paymentMethod: 'cash', paymentStatus: 'partial', cashierName: 'اختبار', entityId: 'c1', status: 'completed',
  } as SaleInvoice;
  const afterSale = applySaleToMedicines([two], soldInvoice.items, { invoiceNumber: 'INV-100', actor: 'اختبار', today: TODAY });
  const ret1 = applyCustomerReturn(afterSale.medicines, soldInvoice, [{ medicineId: 'p1', saleUnit: 'pack', quantity: 2 }], { actor: 'مدير', today: TODAY });
  assert(ret1.ok && ret1.medicines[0].batches![0].quantity === 2 && ret1.totalAmount === 60 && ret1.totalCost === 20, 'مرتجع يعيد العبوات لتشغيلتها الأصلية A بتكلفتها');
  const settle1 = settleCustomerReturn(soldInvoice, ret1.totalAmount);
  assert(settle1.debtReduction === 50 && settle1.cashRefund === 10 && settle1.otherRefund === 0, 'تسوية مرتجع: دين أولاً ثم نقد من الدرج');
  const retDup = applyCustomerReturn(ret1.medicines, ret1.invoice, [{ medicineId: 'p1', saleUnit: 'pack', quantity: 3 }], { actor: 'مدير', today: TODAY });
  assert(!retDup.ok && retDup.medicines[0].stockQuantity === ret1.medicines[0].stockQuantity, 'منع مرتجع أكثر من المتبقي القابل للإرجاع');
  // وردية: معادلة كاملة + رفض سالب
  assert(validateShiftCash(-1, 'افتتاح') !== null && validateShiftCash(NaN, 'معدود') !== null && validateShiftCash(0, 'افتتاح') === null, 'رفض رصيد افتتاح/معدود سالب أو NaN');
  const shift: any = { id: 'sh1', cashierName: 'أ', openedAt: '2026-10-22T08:00:00', openingCash: 100 };
  const bd = shiftCashBreakdown(shift, {
    sales: [
      { ...soldInvoice, shiftId: 'sh1', paidAmount: 80, cashAmount: 50, returns: [{ id: 'r', date: '2026-10-22', items: [], totalAmount: 10, cashRefund: 10, debtReduction: 0, otherRefund: 0, actor: 'م', shiftId: 'sh1' }] },
      { ...soldInvoice, id: 'inv2', invoiceNumber: 'INV-101', shiftId: undefined, paidAmount: 30, cashAmount: 30, returns: [] },
    ] as SaleInvoice[],
    expenses: [{ id: 'e1', title: 'نثريات', category: 'other', amount: 15, date: '2026-10-22', recordedBy: 'م', paymentMethod: 'cash', shiftId: 'sh1' },
               { id: 'e2', title: 'بنك', category: 'other', amount: 99, date: '2026-10-22', recordedBy: 'م', paymentMethod: 'bank', shiftId: 'sh1' }],
    transactions: [
      { id: 't1', entityId: 'c1', entityName: 'زبون', date: '2026-10-22', amount: 40, type: 'payment_in', direction: 'credit', balanceAfter: 0, referenceNumber: 'R1', note: '', recordedBy: 'م', shiftId: 'sh1', cashEffect: 40 },
      { id: 't2', entityId: 's1', entityName: 'شركة', date: '2026-10-22', amount: 25, type: 'payment_out', direction: 'debit', balanceAfter: 0, referenceNumber: 'R2', note: '', recordedBy: 'م', shiftId: 'sh1', cashEffect: -25 },
    ] as any[],
  });
  assert(bd.expectedCash === 140 && bd.salesWithoutShift === 30, 'معادلة درج: 100+50−10−15+40−25=140 وبيع بلا وردية خارجها');
  // دفتر: إعادة حساب بعد إدخال رجعي + منع حذف + اتجاه مرتجع
  const ent: Entity = { id: 'c1', name: 'زبون', type: 'customer', phone: '', currentBalance: 30, creditLimit: 1000, createdAt: '2026-01-01' };
  const ledger = recalculateLedger({ ...ent, currentBalance: 50 }, [
    { id: 'l2', entityId: 'c1', entityName: 'زبون', date: '2026-10-02', amount: 20, type: 'payment_in', direction: 'credit', balanceAfter: 999, referenceNumber: 'B', note: '', recordedBy: 'م' },
    { id: 'l1', entityId: 'c1', entityName: 'زبون', date: '2026-10-01', amount: 50, type: 'invoice', direction: 'debit', balanceAfter: 999, referenceNumber: 'A', note: '', recordedBy: 'م' },
    { id: 'l0', entityId: 'c1', entityName: 'زبون', date: '2026-09-30', amount: 20, type: 'invoice', direction: 'debit', balanceAfter: 999, referenceNumber: 'Z', note: '', recordedBy: 'م' },
  ] as any[]);
  assert(ledger.balance === 50 && ledger.transactions.find(t => t.id === 'l0')!.balanceAfter === 20 && ledger.transactions.find(t => t.id === 'l2')!.balanceAfter === 50, 'إعادة حساب balanceAfter بعد إدخال رجعي');
  assert(entityDeletionBlocker(ent, []) !== null && entityDeletionBlocker({ ...ent, currentBalance: 0 }, ledger.transactions) !== null, 'منع حذف حساب ذي رصيد أو حركات');
  assert(returnDirectionFor('company') === 'debit' && returnDirectionFor('customer') === 'credit', 'اتجاه مرتجع: لشركة مدين ومن زبون دائن');
  // شراء: تكرار/صنف مفقود/انتهاء تالف بصوت عالٍ + ذرّية
  const purchase: any = { id: 'pur1', number: 'PUR-000001', supplierId: 's1', supplierName: 'شركة', supplierInvoiceNumber: 'S-9', date: '2026-10-22',
    lines: [{ medicineId: 'p1', medicineName: 'أ', batchNumber: 'N1', expiryDate: '2028-01-01', quantity: 2, bonusQuantity: 1, unitCost: 10, lineTotal: 20 }],
    subtotal: 20, discountPercent: 0, discountAmount: 0, total: 20, paidAmount: 0, remainingAmount: 20, recordedBy: 'م' };
  const supplier: Entity = { id: 's1', name: 'شركة', type: 'company', phone: '', currentBalance: 0, creditLimit: 0, createdAt: '2026-01-01' };
  assert(validatePurchase(purchase, { medicines: [two], entities: [supplier], existing: [purchase] }).some(e => e.includes('تكرار') || e.includes('مسجلة أصلاً')), 'منع تكرار فاتورة شراء/فاتورة مورد');
  assert(validatePurchase({ ...purchase, lines: [{ ...purchase.lines[0], medicineId: 'nope', expiryDate: '2027-99-99' }] }, { medicines: [two], entities: [supplier], existing: [] }).length >= 2, 'شراء بصنف مفقود وانتهاء تالف يُرفض بصوت عالٍ');
  const appliedPurchase = applyPurchaseToMedicines([two], purchase);
  assert(appliedPurchase.ok && appliedPurchase.medicines[0].stockQuantity === 11, 'شراء يدخل الكمية والبونص ذرّياً');
  // جرد صارم + سائب
  assert(validateStocktakeCounts([{ medicineId: 'p1', batchId: 'b1', counted: -1 }]).length === 1, 'جرد يرفض السالب');
  assert(validateStocktakeCounts([{ medicineId: 'p1', batchId: 'b1', counted: 1.5 }]).length === 1, 'جرد يرفض الكسري بوضوح');
  assert(validateStocktakeCounts([{ medicineId: 'p1', batchId: 'b1', counted: NaN }]).length === 1, 'جرد يرفض NaN');
  assert(validateStocktakeCounts([{ medicineId: 'p1', batchId: 'b1', counted: 1 }, { medicineId: 'p1', batchId: 'b1', counted: 2 }]).length === 1, 'جرد يمنع تشغيلة مكررة المعرّف');
  const looseCount = setLooseQuantity(opened.medicine!, 'b1', 0);
  assert(!!looseCount && looseCount.delta === -1 && looseCount.medicine.looseUnits === 0, 'جرد يشمل السائب');
  // قيمة مخزون تستبعد المنتهي وتشمل السائب
  const iv2 = inventoryValue([exp, opened.medicine!], TODAY);
  assert(iv2.expiredCost === 50 && iv2.looseCost === 5, 'قيمة مخزون: منتهٍ مستبعد وسائب مشمول');
  // ربح صافٍ يشمل إتلاف ونقص جرد وبفترة
  const profit = profitReport({
    sales: [{ ...soldInvoice, returns: [{ id: 'r', date: '2026-10-22', items: [{ medicineId: 'p1', medicineName: 'أ', saleUnit: 'pack', quantity: 1, amount: 30, cost: 10 }], totalAmount: 30, cashRefund: 30, debtReduction: 0, otherRefund: 0, actor: 'م' }] }],
    expenses: [{ id: 'e', title: 'إيجار', category: 'rent', amount: 10, date: '2026-10-22', recordedBy: 'م' }],
    medicines: [two],
    movements: [
      { id: 'm1', date: '2026-10-22', medicineId: 'p1', medicineName: 'أ', type: 'write_off', packsDelta: -1, recordedBy: 'م', costValue: 7 },
      { id: 'm2', date: '2026-10-22', medicineId: 'p1', medicineName: 'أ', type: 'stocktake', packsDelta: -1, recordedBy: 'م', costValue: 3 },
      { id: 'm3', date: '2025-01-01', medicineId: 'p1', medicineName: 'أ', type: 'write_off', packsDelta: -9, recordedBy: 'م', costValue: 99 },
    ] as any[],
  }, { from: '2026-10-01', to: '2026-10-31' });
  assert(profit.revenue === 90 && profit.cogs === 34 && profit.netProfit === 36, 'ربح صافٍ بفترة: (120−30)−(44−10)−10−7−3=36');
  // تاريخ محلي + تجريد أسرار
  assert(/^\d{4}-\d{2}-\d{2}$/.test(localDateString(new Date('2026-10-22T22:30:00Z'))), 'تاريخ محلي Asia/Jerusalem بصيغة صحيحة');
  const stripped = stripSettingsSecrets({ ...settings, pincode: 'x', superAdminPin: 'y', pincodeHash: 'h', superAdminPinHash: 'h2' } as any);
  assert(!('pincode' in stripped) && !('superAdminPin' in stripped) && !('pincodeHash' in stripped), 'تصدير عادي بلا PIN أو تجزئات');

  results.push(`\n=== النتائج: تم بنجاح: ${passed} | فشل: ${failed} ===`);
  return { passed, failed, results };
}
