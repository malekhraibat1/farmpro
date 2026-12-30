import React, { useMemo, useState } from 'react';
import {
  HeartPulse,
  Users,
  Gift,
  ShieldCheck,
  Truck,
  Activity,
  PackageOpen,
  Tag,
  Plus,
  Search,
  Trash2,
  Check,
  Copy,
  Download,
  Upload,
  Printer,
  MessageCircle,
} from 'lucide-react';
import type { AppSettings, Entity, Medicine, UserRole } from '../types';
import type {
  ClaimStatus,
  DeliveryStatus,
  PharmacyCareData,
  ReadingType,
  ReturnDocStatus,
  ServiceKind,
} from '../types/pharmacyCare';
import {
  READING_UNITS,
  activePatients,
  applyClaimPayment,
  applyDeliveryPayment,
  backupCareBeforeImport,
  canRedeem,
  deleteInsurer,
  deleteOrArchivePatient,
  deliveryPaid,
  deliveryTotal,
  earnPointsTxn,
  isValidDateISO,
  jerusalemToday,
  loadCareDataResult,
  claimSummary,
  claimsToCsv,
  deliveryTotals,
  dueRefills,
  loyaltyBalance,
  markRefillDispensed,
  nextDocNumber,
  nextRefillDue,
  validateCareData,
  pointsValue,
  refillReminderText,
  refillStatus,
  returnDocToText,
  returnDocTotal,
  saveCareData,
  shelfLabels,
  splitInsurance,
  upcomingServices,
  validateReading,
  whatsAppLink,
} from '../services/pharmacyCareService';
import { uid } from '../services/saleService';

interface PharmacyCareViewProps {
  medicines: Medicine[];
  entities: Entity[];
  settings: AppSettings;
  currentRole: UserRole;
}

type CareTab = 'patients' | 'loyalty' | 'insurance' | 'delivery' | 'health' | 'returns' | 'labels';

const todayStr = () => jerusalemToday(); // توقيت القدس — لا إزاحة يوم قرب منتصف الليل
const inputCls =
  'w-full p-2 text-xs rounded-xl border border-slate-200 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-cyan-500 font-semibold';
const labelCls = 'text-[11px] font-bold text-slate-500 block mb-1';
const cardCls = 'p-4 rounded-3xl bg-white border border-slate-200 shadow-sm space-y-3';
const btnCls =
  'px-3 py-2 rounded-xl bg-cyan-700 hover:bg-cyan-800 text-white font-bold text-xs shadow-sm active:scale-95 transition flex items-center gap-1.5';
const ghostBtnCls =
  'px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[11px] transition flex items-center gap-1';

const CLAIM_LABELS: Record<ClaimStatus, string> = {
  draft: 'مسودة',
  submitted: 'مقدَّمة',
  approved: 'معتمدة',
  rejected: 'مرفوضة',
  paid: 'مدفوعة',
};
const DELIVERY_LABELS: Record<DeliveryStatus, string> = {
  new: 'جديد',
  preparing: 'قيد التجهيز',
  out: 'خرج للتوصيل',
  delivered: 'تم التسليم',
  cancelled: 'ملغي',
};
const READING_LABELS: Record<ReadingType, string> = {
  blood_pressure: 'ضغط الدم',
  glucose: 'سكر الدم',
  weight: 'الوزن',
  temperature: 'الحرارة',
  oxygen: 'تشبع الأكسجين',
};
const SERVICE_LABELS: Record<ServiceKind, string> = {
  injection: 'حقنة',
  vaccination: 'تطعيم',
  measurement: 'قياس',
  other: 'خدمة أخرى',
};
const RETURN_LABELS: Record<ReturnDocStatus, string> = {
  draft: 'مسودة',
  sent: 'أُرسل للشركة',
  accepted: 'قُبل',
  credited: 'صدر إشعار دائن',
  rejected: 'رُفض',
};

function downloadText(filename: string, text: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob(['\ufeff' + text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const PharmacyCareView: React.FC<PharmacyCareViewProps> = ({
  medicines,
  entities,
  settings,
  currentRole,
}) => {
  const isAdmin = currentRole === 'admin' || currentRole === 'super_admin';
  const [initialLoad] = useState(() => loadCareDataResult());
  const [data, setDataState] = useState<PharmacyCareData>(initialLoad.data);
  const [loadError, setLoadError] = useState(initialLoad.status === 'corrupt' ? initialLoad.error || '' : '');
  const [saveError, setSaveError] = useState('');
  const [tab, setTab] = useState<CareTab>('patients');
  const [msg, setMsg] = useState('');
  const [search, setSearch] = useState('');
  const today = todayStr();
  const currency = settings.currency;

  const flash = (text: string) => {
    setMsg(text);
    setTimeout(() => setMsg(''), 3500);
  };

  /**
   * كل تغيير يُحفظ أولاً: إن فشل الحفظ لا يتغير العرض ولا تظهر رسالة نجاح.
   * ولا حفظ عند الفتح أبداً، فلا تُمحى بيانات تالفة ببيانات فارغة.
   */
  const setData = (
    updater: (prev: PharmacyCareData) => PharmacyCareData,
    successMsg?: string
  ): boolean => {
    const next = updater(data);
    const res = saveCareData(next);
    if (!res.ok) {
      setSaveError(res.error);
      flash(res.error);
      return false;
    }
    setSaveError('');
    setLoadError('');
    setDataState(next);
    if (successMsg) flash(successMsg);
    return true;
  };

  const confirmAdmin = (action: string): boolean => {
    if (!isAdmin) {
      flash(`«${action}» للمدير فقط — سجّل الدخول بصلاحية مدير`);
      return false;
    }
    return true;
  };

  const patientName = (id?: string) => data.patients.find(p => p.id === id)?.name || '';
  const due = useMemo(
    () => dueRefills(data.refills, today, data.settings.refillLeadDays),
    [data.refills, data.settings.refillLeadDays, today]
  );
  const claimsSum = useMemo(() => claimSummary(data.claims), [data.claims]);
  const deliverySum = useMemo(() => deliveryTotals(data.deliveries), [data.deliveries]);
  const upcoming = useMemo(() => upcomingServices(data.services, today, 14), [data.services, today]);

  const tabs: { id: CareTab; label: string; icon: React.ElementType; badge?: number }[] = [
    { id: 'patients', label: 'المرضى وإعادة الصرف', icon: Users, badge: due.length },
    { id: 'loyalty', label: 'الولاء والنقاط', icon: Gift },
    { id: 'insurance', label: 'التأمين والمطالبات', icon: ShieldCheck },
    { id: 'delivery', label: 'التوصيل', icon: Truck, badge: deliverySum.openCount },
    { id: 'health', label: 'قياسات وخدمات', icon: Activity, badge: upcoming.length },
    { id: 'returns', label: 'إرجاع/تبادل الشركات', icon: PackageOpen },
    { id: 'labels', label: 'ملصقات الرفوف', icon: Tag },
  ];

  /* ---------- نماذج الإدخال ---------- */
  const [pName, setPName] = useState('');
  const [pPhone, setPPhone] = useState('');
  const [pAddress, setPAddress] = useState('');
  const [pAllergy, setPAllergy] = useState('');
  const [pInsurerId, setPInsurerId] = useState('');
  const [pMember, setPMember] = useState('');

  const [rPatientId, setRPatientId] = useState('');
  const [rMedicine, setRMedicine] = useState('');
  const [rQty, setRQty] = useState('1');
  const [rCycle, setRCycle] = useState('30');
  const [rLast, setRLast] = useState(today);

  const [lPatientId, setLPatientId] = useState('');
  const [lAmount, setLAmount] = useState('');
  const [lRedeem, setLRedeem] = useState('');
  const [lInvoiceRef, setLInvoiceRef] = useState('');
  const [claimPay, setClaimPay] = useState<Record<string, string>>({});
  const [deliveryPay, setDeliveryPay] = useState<Record<string, string>>({});
  const [pendingImport, setPendingImport] = useState<{ data: PharmacyCareData; counts: Record<string, number> } | null>(null);

  const [insName, setInsName] = useState('');
  const [insCoverage, setInsCoverage] = useState('80');
  const [cPatientId, setCPatientId] = useState('');
  const [cInsurerId, setCInsurerId] = useState('');
  const [cInvoiceRef, setCInvoiceRef] = useState('');
  const [cTotal, setCTotal] = useState('');

  const [dPatientId, setDPatientId] = useState('');
  const [dName, setDName] = useState('');
  const [dPhone, setDPhone] = useState('');
  const [dAddress, setDAddress] = useState('');
  const [dItems, setDItems] = useState('');
  const [dAmount, setDAmount] = useState('');
  const [dFee, setDFee] = useState('0');
  const [dCourier, setDCourier] = useState('');

  const [hPatientId, setHPatientId] = useState('');
  const [hType, setHType] = useState<ReadingType>('blood_pressure');
  const [hValue, setHValue] = useState('');
  const [hSecondary, setHSecondary] = useState('');
  const [sKind, setSKind] = useState<ServiceKind>('injection');
  const [sTitle, setSTitle] = useState('');
  const [sBatch, setSBatch] = useState('');
  const [sFee, setSFee] = useState('0');
  const [sNext, setSNext] = useState('');

  const [retSupplier, setRetSupplier] = useState('');
  const [retSupplierId, setRetSupplierId] = useState('');
  const [retKind, setRetKind] = useState<'return' | 'exchange'>('return');
  const [retMedicine, setRetMedicine] = useState('');
  const [retBatch, setRetBatch] = useState('');
  const [retExpiry, setRetExpiry] = useState('');
  const [retQty, setRetQty] = useState('1');
  const [retCost, setRetCost] = useState('');
  const [retReason, setRetReason] = useState('قريب الانتهاء');

  const [labelSearch, setLabelSearch] = useState('');
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [labelCopies, setLabelCopies] = useState('1');

  const suppliers = entities.filter(e => e.type === 'company' || e.type === 'supplier');

  /* ---------- أفعال ---------- */
  const firstPatientId = () => activePatients(data)[0]?.id || '';
  const strictNum = (v: string): number => (v.trim() === '' ? NaN : Number(v));

  const addPatient = () => {
    if (!pName.trim()) return flash('أدخل اسم المريض');
    const ok = setData(prev => ({
      ...prev,
      patients: [
        {
          id: uid('pat'),
          name: pName.trim(),
          phone: pPhone.trim() || undefined,
          address: pAddress.trim() || undefined,
          allergyNote: pAllergy.trim() || undefined,
          insurerId: pInsurerId || undefined,
          memberNumber: pMember.trim() || undefined,
          createdAt: today,
        },
        ...prev.patients,
      ],
    }));
    if (!ok) return;
    setPName(''); setPPhone(''); setPAddress(''); setPAllergy(''); setPMember('');
    flash('تمت إضافة ملف المريض وحفظه');
  };

  const addRefill = () => {
    const patientId = rPatientId || firstPatientId();
    if (!patientId) return flash('أضف مريضاً أولاً');
    if (!rMedicine.trim()) return flash('أدخل اسم الدواء');
    const cycle = strictNum(rCycle);
    const qty = strictNum(rQty);
    if (!Number.isInteger(cycle) || cycle < 1) return flash('دورة إعادة الصرف أيام صحيحة أكبر من صفر');
    if (!Number.isFinite(qty) || qty <= 0) return flash('أدخل كمية صحيحة أكبر من صفر');
    if (!isValidDateISO(rLast)) return flash('أدخل تاريخ آخر صرف صحيحاً');
    const ok = setData(prev => ({
      ...prev,
      refills: [
        {
          id: uid('ref'), patientId, medicineName: rMedicine.trim(), quantity: qty,
          cycleDays: cycle, lastDispensedAt: rLast, nextDueAt: nextRefillDue(rLast, cycle), active: true,
        },
        ...prev.refills,
      ],
    }));
    if (!ok) return;
    setRMedicine('');
    flash('تمت إضافة الوصفة المتكررة وحفظها');
  };

  const earnPoints = () => {
    const patientId = lPatientId || firstPatientId();
    const res = earnPointsTxn(data.loyaltyTxns, patientId, strictNum(lAmount), lInvoiceRef, data.settings.pointsPerCurrency, today);
    if (!res.ok) return flash(res.error);
    const ok = setData(prev => ({
      ...prev,
      loyaltyTxns: [{ id: uid('loy'), ...res.txn }, ...prev.loyaltyTxns],
    }));
    if (!ok) return;
    setLAmount(''); setLInvoiceRef('');
    flash(`تمت إضافة ${res.txn.points} نقطة وحفظها (مرجع: ${res.txn.invoiceRef})`);
  };

  const redeemPoints = () => {
    const patientId = lPatientId || firstPatientId();
    const points = strictNum(lRedeem);
    if (!patientId) return flash('أضف مريضاً أولاً');
    if (!canRedeem(loyaltyBalance(data.loyaltyTxns, patientId), points)) {
      return flash('النقاط المطلوبة أكبر من الرصيد أو ليست عدداً صحيحاً موجباً');
    }
    const ok = setData(prev => ({
      ...prev,
      loyaltyTxns: [
        { id: uid('loy'), patientId, date: today, points: -points, reason: 'استبدال نقاط' },
        ...prev.loyaltyTxns,
      ],
    }));
    if (!ok) return;
    setLRedeem('');
    flash(`تم استبدال ${points} نقطة بقيمة ${pointsValue(points, data.settings.pointValue)} ${currency} وحُفظ`);
  };

  const addInsurer = () => {
    if (!insName.trim()) return flash('أدخل اسم شركة التأمين');
    const coverage = strictNum(insCoverage);
    if (!Number.isFinite(coverage) || coverage < 0 || coverage > 100) return flash('نسبة التغطية بين 0 و100');
    const ok = setData(prev => ({
      ...prev,
      insurers: [{ id: uid('ins'), name: insName.trim(), coveragePercent: coverage }, ...prev.insurers],
    }));
    if (!ok) return;
    setInsName('');
    flash('تمت إضافة شركة التأمين وحفظها');
  };

  const addClaim = () => {
    const insurer = data.insurers.find(i => i.id === (cInsurerId || data.insurers[0]?.id));
    const patient = activePatients(data).find(p => p.id === (cPatientId || firstPatientId()));
    const total = strictNum(cTotal);
    if (!insurer) return flash('أضف شركة تأمين أولاً');
    if (!patient) return flash('أضف مريضاً أولاً');
    if (!Number.isFinite(total) || total <= 0) return flash('أدخل قيمة فاتورة صحيحة أكبر من صفر');
    const split = splitInsurance(total, insurer.coveragePercent);
    const ok = setData(prev => ({
      ...prev,
      claims: [
        {
          id: uid('clm'),
          number: nextDocNumber('CLM', prev.claims.map(c => c.number)),
          patientId: patient.id, patientName: patient.name,
          insurerId: insurer.id, insurerName: insurer.name,
          invoiceRef: cInvoiceRef.trim() || undefined,
          date: today, total: Math.round(total * 100) / 100,
          insurerShare: split.insurerShare, patientShare: split.patientShare,
          status: 'draft' as ClaimStatus, paidAmount: 0,
        },
        ...prev.claims,
      ],
    }));
    if (!ok) return;
    setCTotal(''); setCInvoiceRef('');
    flash(`تم إنشاء مطالبة وحفظها: التأمين ${split.insurerShare} والمريض ${split.patientShare} ${currency}`);
  };

  const setClaimStatus = (id: string, status: ClaimStatus) => {
    if (status === 'paid') {
      return flash('«مدفوعة» تُسجَّل بدفعة فعلية من خانة «دفعة من الشركة» حتى يكتمل المبلغ — لا تُعلَّم شكلياً');
    }
    setData(prev => ({
      ...prev,
      claims: prev.claims.map(c =>
        c.id === id
          ? { ...c, status, submittedAt: status === 'submitted' ? today : c.submittedAt }
          : c
      ),
    }), 'حُفظت حالة المطالبة');
  };

  const payClaim = (id: string) => {
    const claim = data.claims.find(c => c.id === id);
    if (!claim) return;
    const res = applyClaimPayment(claim, strictNum(claimPay[id] || ''), today);
    if (!res.ok) return flash(res.error);
    const ok = setData(prev => ({ ...prev, claims: prev.claims.map(c => (c.id === id ? res.value : c)) }));
    if (!ok) return;
    setClaimPay(prev => ({ ...prev, [id]: '' }));
    flash(`سُجّلت دفعة وحُفظت — المدفوع الآن ${res.value.paidAmount} من ${claim.insurerShare} ${currency}${res.value.status === 'paid' ? ' (اكتملت المطالبة)' : ''}`);
  };

  const addDelivery = () => {
    const patient = activePatients(data).find(p => p.id === dPatientId);
    const name = patient?.name || dName.trim();
    const amount = strictNum(dAmount);
    const fee = dFee.trim() === '' ? 0 : strictNum(dFee);
    if (!name || !dAddress.trim()) return flash('أدخل اسم الزبون (أو اختر مريضاً) والعنوان');
    if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(fee) || fee < 0 || amount + fee <= 0) {
      return flash('أدخل قيمة ورسم توصيل صحيحين (لا سالب ولا NaN) وإجمالياً أكبر من صفر');
    }
    const ok = setData(prev => ({
      ...prev,
      deliveries: [
        {
          id: uid('dlv'),
          number: nextDocNumber('DLV', prev.deliveries.map(o => o.number)),
          patientId: patient?.id, customerName: name,
          phone: dPhone.trim() || patient?.phone || undefined,
          address: dAddress.trim(), itemsText: dItems.trim(),
          amount, deliveryFee: fee, paidAmount: 0,
          status: 'new' as DeliveryStatus,
          courier: dCourier.trim() || undefined, date: today,
        },
        ...prev.deliveries,
      ],
    }));
    if (!ok) return;
    setDName(''); setDPhone(''); setDAddress(''); setDItems(''); setDAmount('');
    flash('تمت إضافة طلب التوصيل وحفظه');
  };

  const payDelivery = (id: string) => {
    const order = data.deliveries.find(o => o.id === id);
    if (!order) return;
    const res = applyDeliveryPayment(order, strictNum(deliveryPay[id] || ''), today);
    if (!res.ok) return flash(res.error);
    const ok = setData(prev => ({ ...prev, deliveries: prev.deliveries.map(o => (o.id === id ? res.value : o)) }));
    if (!ok) return;
    setDeliveryPay(prev => ({ ...prev, [id]: '' }));
    flash(`سُجّلت دفعة توصيل وحُفظت — المحصّل الآن ${res.value.paidAmount} من ${deliveryTotal(order)} ${currency}`);
  };

  const addReading = () => {
    const patient = activePatients(data).find(p => p.id === (hPatientId || firstPatientId()));
    if (!patient) return flash('أضف ملف مريض واختره — القياس يُربط بمعرّف المريض لا بالاسم الحر');
    const value = strictNum(hValue);
    const secondary = hSecondary ? strictNum(hSecondary) : undefined;
    const err = validateReading(hType, value, secondary);
    if (err) return flash(err);
    const ok = setData(prev => ({
      ...prev,
      readings: [
        {
          id: uid('rdg'), patientId: patient.id, patientName: patient.name,
          type: hType, value,
          secondaryValue: hType === 'blood_pressure' ? secondary : undefined,
          unit: READING_UNITS[hType], date: today,
        },
        ...prev.readings,
      ],
    }));
    if (!ok) return;
    setHValue(''); setHSecondary('');
    flash('تم تسجيل القياس وحفظه (تسجيل فقط دون تفسير طبي)');
  };

  const addService = () => {
    const patient = activePatients(data).find(p => p.id === (hPatientId || firstPatientId()));
    if (!patient) return flash('أضف ملف مريض واختره — الخدمة تُربط بمعرّف المريض لا بالاسم الحر');
    if (!sTitle.trim()) return flash('أدخل وصف الخدمة/اللقاح');
    const fee = sFee.trim() === '' ? 0 : strictNum(sFee);
    if (!Number.isFinite(fee) || fee < 0) return flash('أدخل أجراً صحيحاً لا يقل عن صفر');
    if (sNext && !isValidDateISO(sNext)) return flash('موعد الجرعة التالية غير صحيح');
    const ok = setData(prev => ({
      ...prev,
      services: [
        {
          id: uid('srv'), patientId: patient.id, patientName: patient.name,
          kind: sKind, title: sTitle.trim(),
          batchNumber: sBatch.trim() || undefined,
          fee, date: today, nextDueAt: sNext || undefined,
        },
        ...prev.services,
      ],
    }));
    if (!ok) return;
    setSTitle(''); setSBatch(''); setSNext('');
    flash('تم تسجيل الخدمة وحفظها');
  };

  const addReturnDoc = () => {
    const supplier = suppliers.find(su => su.id === retSupplierId);
    const supplierName = supplier?.name || retSupplier.trim();
    if (!supplierName) return flash('اختر الشركة أو أدخل اسمها');
    if (!retMedicine.trim()) return flash('أدخل اسم الدواء');
    const qty = strictNum(retQty);
    const cost = strictNum(retCost);
    if (!Number.isFinite(qty) || qty <= 0) return flash('أدخل كمية صحيحة أكبر من صفر');
    if (!Number.isFinite(cost) || cost < 0) return flash('أدخل تكلفة صحيحة لا تقل عن صفر');
    if (retExpiry && !isValidDateISO(retExpiry)) return flash('تاريخ الانتهاء غير صحيح');
    const ok = setData(prev => ({
      ...prev,
      returnDocs: [
        {
          id: uid('ret'),
          number: nextDocNumber('RET', prev.returnDocs.map(d => d.number)),
          supplierId: supplier?.id, supplierName,
          date: today, kind: retKind, status: 'draft' as ReturnDocStatus,
          lines: [
            {
              medicineName: retMedicine.trim(),
              batchNumber: retBatch.trim() || undefined,
              expiryDate: retExpiry || undefined,
              quantity: qty, unitCost: cost, reason: retReason,
            },
          ],
        },
        ...prev.returnDocs,
      ],
    }));
    if (!ok) return;
    setRetMedicine(''); setRetBatch(''); setRetCost('');
    flash('تم إنشاء مستند الإرجاع/التبادل وحفظه (توثيق فقط — خصم المخزون من شاشة المخزون)');
  };

  const printLabels = () => {
    const chosen = medicines.filter(m => labelIds.includes(m.id));
    if (!chosen.length) return flash('اختر صنفاً واحداً على الأقل');
    const labels = shelfLabels(chosen, parseInt(labelCopies, 10) || 1);
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const html = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>ملصقات رفوف</title>
<style>body{font-family:sans-serif}.grid{display:flex;flex-wrap:wrap;gap:8px}.label{border:1px dashed #999;border-radius:8px;padding:10px;width:170px;text-align:center}.name{font-weight:700;font-size:15px}.price{font-size:22px;font-weight:900}.code{font-size:11px;letter-spacing:2px}</style></head>
<body><div class="grid">${labels
      .map(
        l =>
          `<div class="label"><div class="name">${esc(l.name)}</div><div class="price">${l.price} ${esc(currency)}</div><div class="code">${esc(l.barcode)}</div></div>`
      )
      .join('')}</div><script>window.onload=function(){window.print()}</script></body></html>`;
    const w = window.open('', '_blank');
    if (!w) return flash('المتصفح منع نافذة الطباعة');
    w.document.write(html);
    w.document.close();
  };

  /* تصدير/استيراد/حذف حساس: مدير فقط، بتحذير وتأكيد ومعاينة */
  const exportCare = () => {
    if (!confirmAdmin('تصدير بيانات المرضى')) return;
    const warn =
      'تحذير: هذا الملف JSON صريح غير مشفّر ويحتوي بيانات مرضى حساسة (أسماء، هواتف، عناوين، قياسات، مطالبات). ' +
      'احفظه في مكان آمن ولا ترسله إلا لجهة موثوقة. للنسخ الاحتياطي اليومي استخدم النسخة المشفّرة العامة. متابعة التصدير؟';
    if (!window.confirm(warn)) return;
    downloadText('pharmacy-care-SENSITIVE.json', JSON.stringify(data, null, 2), 'application/json');
    flash('تم تصدير الملف الحساس — احفظه بأمان');
  };

  const exportClaimsCsv = () => {
    if (!confirmAdmin('تصدير مطالبات التأمين')) return;
    if (!window.confirm('ملف CSV يحتوي أسماء مرضى ومبالغ مطالبات (بيانات حساسة غير مشفّرة). متابعة؟')) return;
    downloadText('insurance-claims.csv', claimsToCsv(data.claims), 'text/csv;charset=utf-8');
  };

  const importCare = (file: File) => {
    if (!confirmAdmin('استيراد بيانات المرضى')) return;
    file
      .text()
      .then(text => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return flash('ملف الاستيراد ليس JSON صالحاً — لم يتغير شيء');
        }
        const v = validateCareData(parsed);
        if (!v.ok || !v.data || !v.counts) {
          return flash(`رُفض الاستيراد ولم يتغير شيء: ${v.errors[0] || 'بيانات غير صالحة'}`);
        }
        setPendingImport({ data: v.data, counts: v.counts });
      })
      .catch(() => flash('تعذّرت قراءة ملف الاستيراد — لم يتغير شيء'));
  };

  const confirmImport = () => {
    if (!pendingImport) return;
    const backup = backupCareBeforeImport(data);
    if (!backup.ok) return flash(backup.error);
    const ok = setData(() => pendingImport.data);
    if (!ok) return;
    setPendingImport(null);
    flash('تم الاستيراد والحفظ. البيانات السابقة محفوظة في نسخة «قبل الاستيراد» على هذا الجهاز');
  };

  const removePatient = (patientId: string, name: string) => {
    if (!confirmAdmin('حذف/أرشفة ملف مريض')) return;
    const { data: next, archived } = deleteOrArchivePatient(data, patientId, today);
    const msg = archived
      ? `للمريض «${name}» سجلات مرتبطة، فسيُؤرشف بدل الحذف (تبقى سجلاته مرتبطة به وتُوقف وصفاته). متابعة؟`
      : `حذف ملف «${name}» نهائياً؟ لا سجلات مرتبطة به.`;
    if (!window.confirm(msg)) return;
    if (setData(() => next)) flash(archived ? 'أُرشف ملف المريض وحُفظ' : 'حُذف ملف المريض وحُفظ');
  };

  const removeRecord = (label: string, updater: (prev: PharmacyCareData) => PharmacyCareData) => {
    if (!confirmAdmin(`حذف ${label}`)) return;
    if (!window.confirm(`حذف ${label} نهائياً؟ لا يمكن التراجع إلا من نسخة احتياطية.`)) return;
    if (setData(updater)) flash(`حُذف ${label} وحُفظ`);
  };

  const removeInsurer = (insurerId: string, name: string) => {
    if (!confirmAdmin('حذف شركة تأمين')) return;
    const res = deleteInsurer(data, insurerId);
    if (!res.ok) return flash(res.error);
    if (!window.confirm(`حذف شركة «${name}»؟`)) return;
    if (setData(() => res.value)) flash('حُذفت شركة التأمين وحُفظ');
  };

  const filteredPatients = activePatients(data).filter(
    p => !search || p.name.includes(search) || (p.phone || '').includes(search)
  );

  const patientOptions = (
    <>
      {activePatients(data).map(p => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </>
  );

  return (
    <div className="space-y-5 pb-12 animate-in fade-in duration-200" dir="rtl">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl sm:text-2xl font-black text-slate-900 flex items-center gap-2">
            <HeartPulse className="w-6 h-6 text-cyan-700" />
            <span>خدمات الصيدلية والمرضى</span>
          </h2>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
            ملفات مرضى ووصفات متكررة، ولاء، تأمين ومطالبات، توصيل، قياسات وخدمات، ومستندات
            إرجاع/تبادل — تعمل دون إنترنت وتُحفظ على هذا الجهاز.
          </p>
        </div>
        {isAdmin ? (
          <div className="flex gap-2">
            <button className={ghostBtnCls} onClick={exportCare}>
              <Download className="w-3.5 h-3.5" /> تصدير حساس (مدير)
            </button>
            <label className={`${ghostBtnCls} cursor-pointer`}>
              <Upload className="w-3.5 h-3.5" /> استيراد (مدير)
              <input
                type="file"
                accept="application/json"
                className="hidden"
                onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importCare(f); }}
              />
            </label>
          </div>
        ) : (
          <p className="text-[11px] text-slate-500 font-bold">التصدير/الاستيراد/الحذف للمدير فقط</p>
        )}
      </div>

      {msg && (
        <div className="p-3 rounded-2xl bg-cyan-50 border border-cyan-200 text-cyan-900 text-xs font-bold">
          {msg}
        </div>
      )}
      {(loadError || saveError) && (
        <div className="p-3 rounded-2xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-bold">
          {loadError || saveError}
        </div>
      )}
      {pendingImport && (
        <div className="p-4 rounded-3xl bg-amber-50 border border-amber-300 text-xs space-y-2">
          <p className="font-black text-amber-900">معاينة الاستيراد — لم يتغير شيء بعد</p>
          <p>
            الملف صالح وسيستبدل البيانات الحالية بـ: مرضى {pendingImport.counts.patients}، وصفات {pendingImport.counts.refills}،
            حركات نقاط {pendingImport.counts.loyaltyTxns}، مطالبات {pendingImport.counts.claims}، توصيل {pendingImport.counts.deliveries}،
            قياسات {pendingImport.counts.readings}، خدمات {pendingImport.counts.services}، مستندات إرجاع {pendingImport.counts.returnDocs}.
            الحالية: مرضى {data.patients.length}، مطالبات {data.claims.length}، توصيل {data.deliveries.length}.
            قبل الاستبدال تُحفظ نسخة من الحالية على هذا الجهاز.
          </p>
          <div className="flex gap-2">
            <button className={btnCls} onClick={confirmImport}>تأكيد الاستبدال</button>
            <button className={ghostBtnCls} onClick={() => setPendingImport(null)}>إلغاء</button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: 'وصفات مستحقة/قريبة', value: due.length },
          { label: 'طلبات توصيل مفتوحة', value: deliverySum.openCount },
          { label: `مستحق من التأمين (${currency})`, value: claimsSum.outstanding },
          { label: 'جرعات/خدمات خلال أسبوعين', value: upcoming.length },
        ].map(card => (
          <div key={card.label} className="p-3 rounded-2xl bg-slate-900 text-white">
            <div className="text-[11px] text-slate-300">{card.label}</div>
            <div className="text-xl font-black font-mono">{card.value}</div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        {tabs.map(t => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${
                tab === t.id ? 'bg-cyan-700 text-white shadow' : 'bg-white border border-slate-200 text-slate-700'
              }`}
            >
              <Icon className="w-4 h-4" />
              {t.label}
              {!!t.badge && (
                <span className="px-1.5 rounded-full bg-amber-400 text-slate-900 text-[10px] font-black">
                  {t.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {tab === 'patients' && (
        <div className="space-y-4">
          <div className={cardCls}>
            <h3 className="font-black text-sm text-slate-800">ملف مريض جديد</h3>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              <div><span className={labelCls}>الاسم *</span><input className={inputCls} value={pName} onChange={e => setPName(e.target.value)} /></div>
              <div><span className={labelCls}>الهاتف (للتذكير)</span><input className={inputCls} value={pPhone} onChange={e => setPPhone(e.target.value)} inputMode="tel" /></div>
              <div><span className={labelCls}>العنوان</span><input className={inputCls} value={pAddress} onChange={e => setPAddress(e.target.value)} /></div>
              <div><span className={labelCls}>حساسية/تنبيه كما أفاد المريض</span><input className={inputCls} value={pAllergy} onChange={e => setPAllergy(e.target.value)} /></div>
              <div>
                <span className={labelCls}>شركة التأمين</span>
                <select className={inputCls} value={pInsurerId} onChange={e => setPInsurerId(e.target.value)}>
                  <option value="">بدون تأمين</option>
                  {data.insurers.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}
                </select>
              </div>
              <div><span className={labelCls}>رقم العضوية</span><input className={inputCls} value={pMember} onChange={e => setPMember(e.target.value)} /></div>
            </div>
            <button className={btnCls} onClick={addPatient}><Plus className="w-4 h-4" /> إضافة مريض</button>
          </div>

          <div className={cardCls}>
            <h3 className="font-black text-sm text-slate-800">وصفة متكررة (دواء مزمن)</h3>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
              <div><span className={labelCls}>المريض</span><select className={inputCls} value={rPatientId} onChange={e => setRPatientId(e.target.value)}>{patientOptions}</select></div>
              <div><span className={labelCls}>الدواء *</span><input className={inputCls} value={rMedicine} onChange={e => setRMedicine(e.target.value)} list="care-medicines" /></div>
              <div><span className={labelCls}>الكمية</span><input className={inputCls} type="number" min="1" value={rQty} onChange={e => setRQty(e.target.value)} /></div>
              <div><span className={labelCls}>كل كم يوم</span><input className={inputCls} type="number" min="1" value={rCycle} onChange={e => setRCycle(e.target.value)} /></div>
              <div><span className={labelCls}>آخر صرف</span><input className={inputCls} type="date" value={rLast} onChange={e => setRLast(e.target.value)} /></div>
            </div>
            <datalist id="care-medicines">
              {medicines.map(m => <option key={m.id} value={m.tradeName} />)}
            </datalist>
            <button className={btnCls} onClick={addRefill}><Plus className="w-4 h-4" /> إضافة وصفة متكررة</button>
          </div>

          {due.length > 0 && (
            <div className="p-4 rounded-3xl bg-amber-50 border border-amber-200 space-y-2">
              <h3 className="font-black text-sm text-amber-900">مستحق إعادة الصرف الآن/قريباً ({due.length})</h3>
              {due.map(plan => {
                const patient = data.patients.find(p => p.id === plan.patientId);
                const text = refillReminderText(patient?.name || '', [plan.medicineName], settings.pharmacyName);
                const link = patient?.phone
                  ? whatsAppLink(patient.phone, data.settings.whatsappCountryCode, text)
                  : '';
                return (
                  <div key={plan.id} className="flex flex-wrap items-center gap-2 bg-white rounded-2xl p-2.5 border border-amber-100 text-xs">
                    <span className="font-black">{patient?.name}</span>
                    <span>{plan.medicineName} × {plan.quantity}</span>
                    <span className={refillStatus(plan, today, data.settings.refillLeadDays) === 'overdue' ? 'text-rose-700 font-black' : 'text-amber-700 font-bold'}>
                      الاستحقاق: {plan.nextDueAt}
                    </span>
                    <span className="flex-1" />
                    {link && (
                      <a className={ghostBtnCls} href={link} target="_blank" rel="noreferrer">
                        <MessageCircle className="w-3.5 h-3.5" /> تذكير واتساب
                      </a>
                    )}
                    <button
                      className={ghostBtnCls}
                      onClick={() => { void navigator.clipboard?.writeText(text); flash('تم نسخ نص التذكير'); }}
                    >
                      <Copy className="w-3.5 h-3.5" /> نسخ التذكير
                    </button>
                    <button
                      className={btnCls}
                      onClick={() =>
                        setData(prev => ({
                          ...prev,
                          refills: prev.refills.map(p => (p.id === plan.id ? markRefillDispensed(p, today) : p)),
                        }))
                      }
                    >
                      <Check className="w-4 h-4" /> تم الصرف اليوم
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input className={`${inputCls} pr-9`} placeholder="بحث باسم المريض أو هاتفه..." value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          <div className="grid md:grid-cols-2 gap-3">
            {filteredPatients.map(patient => {
              const plans = data.refills.filter(r => r.patientId === patient.id);
              const balance = loyaltyBalance(data.loyaltyTxns, patient.id);
              return (
                <div key={patient.id} className={cardCls}>
                  <div className="flex items-center gap-2">
                    <span className="font-black text-sm">{patient.name}</span>
                    {balance !== 0 && <span className="text-[11px] px-2 py-0.5 rounded-full bg-violet-100 text-violet-800 font-bold">{balance} نقطة</span>}
                    <span className="flex-1" />
                    {isAdmin && (
                    <button
                      className="text-rose-600"
                      title="حذف/أرشفة الملف (مدير)"
                      onClick={() => removePatient(patient.id, patient.name)}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-500 space-y-0.5">
                    {patient.phone && <div>الهاتف: {patient.phone}</div>}
                    {patient.address && <div>العنوان: {patient.address}</div>}
                    {patient.allergyNote && <div className="text-rose-700 font-bold">تنبيه المريض: {patient.allergyNote}</div>}
                    {patient.memberNumber && <div>رقم العضوية: {patient.memberNumber}</div>}
                  </div>
                  {plans.map(plan => (
                    <div key={plan.id} className="flex items-center gap-2 text-xs bg-slate-50 rounded-xl p-2">
                      <span className="font-bold">{plan.medicineName} × {plan.quantity}</span>
                      <span className="text-slate-500">كل {plan.cycleDays} يوم — التالي: {plan.nextDueAt}</span>
                      <span className="flex-1" />
                      <button
                        className={ghostBtnCls}
                        onClick={() =>
                          setData(prev => ({
                            ...prev,
                            refills: prev.refills.map(p => (p.id === plan.id ? { ...p, active: !p.active } : p)),
                          }))
                        }
                      >
                        {plan.active ? 'إيقاف' : 'تفعيل'}
                      </button>
                    </div>
                  ))}
                </div>
              );
            })}
            {!filteredPatients.length && <p className="text-xs text-slate-500">لا ملفات مرضى بعد.</p>}
          </div>
        </div>
      )}

      {tab === 'loyalty' && (
        <div className="space-y-4">
          <div className={cardCls}>
            <h3 className="font-black text-sm">إعدادات الولاء{isAdmin ? '' : ' (تعديلها للمدير فقط)'}</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <span className={labelCls}>نقاط مقابل كل 1 {currency}</span>
                <input className={inputCls} type="number" min="0" step="0.1" value={data.settings.pointsPerCurrency} disabled={!isAdmin}
                  onChange={e => setData(prev => ({ ...prev, settings: { ...prev.settings, pointsPerCurrency: Math.max(0, parseFloat(e.target.value) || 0) } }))} />
              </div>
              <div>
                <span className={labelCls}>قيمة النقطة ({currency})</span>
                <input className={inputCls} type="number" min="0" step="0.001" value={data.settings.pointValue} disabled={!isAdmin}
                  onChange={e => setData(prev => ({ ...prev, settings: { ...prev.settings, pointValue: Math.max(0, parseFloat(e.target.value) || 0) } }))} />
              </div>
              <div>
                <span className={labelCls}>تنبيه إعادة الصرف قبل (أيام)</span>
                <input className={inputCls} type="number" min="0" value={data.settings.refillLeadDays} disabled={!isAdmin}
                  onChange={e => setData(prev => ({ ...prev, settings: { ...prev.settings, refillLeadDays: Math.max(0, parseInt(e.target.value, 10) || 0) } }))} />
              </div>
              <div>
                <span className={labelCls}>رمز دولة واتساب</span>
                <input className={inputCls} value={data.settings.whatsappCountryCode} disabled={!isAdmin}
                  onChange={e => setData(prev => ({ ...prev, settings: { ...prev.settings, whatsappCountryCode: e.target.value.replace(/\D/g, '') } }))} />
              </div>
            </div>
          </div>
          <div className={cardCls}>
            <h3 className="font-black text-sm">كسب / استبدال نقاط</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2 items-end">
              <div><span className={labelCls}>المريض</span><select className={inputCls} value={lPatientId} onChange={e => setLPatientId(e.target.value)}>{patientOptions}</select></div>
              <div><span className={labelCls}>مبلغ الشراء ({currency})</span><input className={inputCls} type="number" min="0" value={lAmount} onChange={e => setLAmount(e.target.value)} /></div>
              <div><span className={labelCls}>مرجع الفاتورة/العملية *</span><input className={inputCls} value={lInvoiceRef} onChange={e => setLInvoiceRef(e.target.value)} placeholder="INV-..." /></div>
              <button className={btnCls} onClick={earnPoints}><Plus className="w-4 h-4" /> إضافة نقاط الشراء</button>
              <div className="text-xs font-bold text-slate-600">
                الرصيد: {loyaltyBalance(data.loyaltyTxns, lPatientId || activePatients(data)[0]?.id || '')} نقطة
                ({pointsValue(loyaltyBalance(data.loyaltyTxns, lPatientId || activePatients(data)[0]?.id || ''), data.settings.pointValue)} {currency})
              </div>
              <div><span className={labelCls}>نقاط للاستبدال</span><input className={inputCls} type="number" min="1" value={lRedeem} onChange={e => setLRedeem(e.target.value)} /></div>
              <button className={btnCls} onClick={redeemPoints}><Gift className="w-4 h-4" /> استبدال</button>
            </div>
            <p className="text-[11px] text-slate-500">الاستبدال يسجّل النقاط فقط؛ طبّق الخصم المقابل يدوياً في نقطة البيع.</p>
          </div>
          <div className={cardCls}>
            <h3 className="font-black text-sm">آخر حركات النقاط</h3>
            {data.loyaltyTxns.slice(0, 30).map(t => (
              <div key={t.id} className="flex gap-2 text-xs border-b border-slate-100 pb-1.5">
                <span className="font-bold">{patientName(t.patientId)}</span>
                <span className={t.points >= 0 ? 'text-emerald-700 font-black' : 'text-rose-700 font-black'}>
                  {t.points >= 0 ? '+' : ''}{t.points}
                </span>
                <span className="text-slate-500">{t.reason}{t.invoiceRef ? ` (${t.invoiceRef})` : ''} — {t.date}</span>
              </div>
            ))}
            {!data.loyaltyTxns.length && <p className="text-xs text-slate-500">لا حركات بعد.</p>}
          </div>
        </div>
      )}

      {tab === 'insurance' && (
        <div className="space-y-4">
          <div className="grid md:grid-cols-2 gap-3">
            <div className={cardCls}>
              <h3 className="font-black text-sm">شركة تأمين جديدة</h3>
              <div className="grid grid-cols-2 gap-2">
                <div><span className={labelCls}>الاسم *</span><input className={inputCls} value={insName} onChange={e => setInsName(e.target.value)} /></div>
                <div><span className={labelCls}>نسبة التغطية %</span><input className={inputCls} type="number" min="0" max="100" value={insCoverage} onChange={e => setInsCoverage(e.target.value)} /></div>
              </div>
              <button className={btnCls} onClick={addInsurer}><Plus className="w-4 h-4" /> إضافة شركة</button>
              {data.insurers.map(i => (
                <div key={i.id} className="text-xs flex gap-2 items-center"><span className="font-bold">{i.name}</span><span className="text-slate-500">تغطية {i.coveragePercent}% — المريض يدفع {100 - i.coveragePercent}%</span><span className="flex-1" />{isAdmin && <button className="text-rose-600" title="حذف الشركة (مدير)" onClick={() => removeInsurer(i.id, i.name)}><Trash2 className="w-3.5 h-3.5" /></button>}</div>
              ))}
            </div>
            <div className={cardCls}>
              <h3 className="font-black text-sm">مطالبة جديدة</h3>
              <div className="grid grid-cols-2 gap-2">
                <div><span className={labelCls}>المريض</span><select className={inputCls} value={cPatientId} onChange={e => setCPatientId(e.target.value)}>{patientOptions}</select></div>
                <div>
                  <span className={labelCls}>شركة التأمين</span>
                  <select className={inputCls} value={cInsurerId} onChange={e => setCInsurerId(e.target.value)}>
                    {data.insurers.map(i => <option key={i.id} value={i.id}>{i.name} ({i.coveragePercent}%)</option>)}
                  </select>
                </div>
                <div><span className={labelCls}>مرجع الفاتورة</span><input className={inputCls} value={cInvoiceRef} onChange={e => setCInvoiceRef(e.target.value)} placeholder="INV-..." /></div>
                <div><span className={labelCls}>قيمة الفاتورة ({currency})</span><input className={inputCls} type="number" min="0" value={cTotal} onChange={e => setCTotal(e.target.value)} /></div>
              </div>
              <button className={btnCls} onClick={addClaim}><Plus className="w-4 h-4" /> إنشاء مطالبة وتقسيم الحصص</button>
            </div>
          </div>
          <div className={cardCls}>
            <div className="flex items-center gap-2">
              <h3 className="font-black text-sm">المطالبات ({claimsSum.totalClaims})</h3>
              <span className="text-[11px] text-slate-500">
                مستحق غير مدفوع: {claimsSum.outstanding} {currency} — مدفوع: {claimsSum.paidTotal} — مرفوضة: {claimsSum.rejectedCount} — مسودات: {claimsSum.draftCount}
              </span>
              <span className="flex-1" />
              <button className={ghostBtnCls} onClick={exportClaimsCsv}>
                <Download className="w-3.5 h-3.5" /> تصدير CSV
              </button>
            </div>
            {data.claims.map(c => (
              <div key={c.id} className="flex flex-wrap items-center gap-2 text-xs bg-slate-50 rounded-2xl p-2.5">
                <span className="font-mono font-bold">{c.number}</span>
                <span className="font-bold">{c.patientName}</span>
                <span className="text-slate-500">{c.insurerName} — {c.date}{c.invoiceRef ? ` — ${c.invoiceRef}` : ''}</span>
                <span>الإجمالي {c.total} | التأمين {c.insurerShare} | المريض {c.patientShare} | مدفوع {c.paidAmount ?? (c.status === 'paid' ? c.insurerShare : 0)} | متبقٍ {Math.max(0, Math.round((c.insurerShare - (c.paidAmount ?? (c.status === 'paid' ? c.insurerShare : 0))) * 100) / 100)} {currency}</span>
                <span className="flex-1" />
                <input className="w-24 p-1.5 text-[11px] rounded-lg border border-slate-200 bg-white font-bold" type="number" min="0" step="0.01" placeholder="دفعة من الشركة" value={claimPay[c.id] || ''} onChange={e => setClaimPay(prev => ({ ...prev, [c.id]: e.target.value }))} />
                <button className={ghostBtnCls} onClick={() => payClaim(c.id)}>تسجيل دفعة</button>
                {isAdmin && <button className="text-rose-600" title="حذف المطالبة (مدير)" onClick={() => removeRecord(`المطالبة ${c.number}`, prev => ({ ...prev, claims: prev.claims.filter(x => x.id !== c.id) }))}><Trash2 className="w-3.5 h-3.5" /></button>}
                <select className="p-1.5 text-[11px] rounded-lg border border-slate-200 bg-white font-bold" value={c.status} onChange={e => setClaimStatus(c.id, e.target.value as ClaimStatus)}>
                  {(Object.keys(CLAIM_LABELS) as ClaimStatus[]).map(s => <option key={s} value={s}>{CLAIM_LABELS[s]}</option>)}
                </select>
              </div>
            ))}
            {!data.claims.length && <p className="text-xs text-slate-500">لا مطالبات بعد.</p>}
          </div>
        </div>
      )}

      {tab === 'delivery' && (
        <div className="space-y-4">
          <div className={cardCls}>
            <h3 className="font-black text-sm">طلب توصيل جديد</h3>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              <div><span className={labelCls}>مريض مسجّل (اختياري — يربط الطلب بمعرّفه)</span><select className={inputCls} value={dPatientId} onChange={e => setDPatientId(e.target.value)}><option value="">زبون غير مسجّل</option>{patientOptions}</select></div>
              <div><span className={labelCls}>اسم الزبون {dPatientId ? '' : '*'}</span><input className={inputCls} value={dName} onChange={e => setDName(e.target.value)} disabled={!!dPatientId} /></div>
              <div><span className={labelCls}>الهاتف</span><input className={inputCls} value={dPhone} onChange={e => setDPhone(e.target.value)} inputMode="tel" /></div>
              <div><span className={labelCls}>العنوان *</span><input className={inputCls} value={dAddress} onChange={e => setDAddress(e.target.value)} /></div>
              <div><span className={labelCls}>الأصناف</span><input className={inputCls} value={dItems} onChange={e => setDItems(e.target.value)} /></div>
              <div><span className={labelCls}>القيمة ({currency})</span><input className={inputCls} type="number" min="0" value={dAmount} onChange={e => setDAmount(e.target.value)} /></div>
              <div><span className={labelCls}>رسم التوصيل</span><input className={inputCls} type="number" min="0" value={dFee} onChange={e => setDFee(e.target.value)} /></div>
              <div><span className={labelCls}>المندوب</span><input className={inputCls} value={dCourier} onChange={e => setDCourier(e.target.value)} /></div>
            </div>
            <button className={btnCls} onClick={addDelivery}><Plus className="w-4 h-4" /> إضافة طلب</button>
          </div>
          <div className={cardCls}>
            <h3 className="font-black text-sm">
              الطلبات — مفتوحة: {deliverySum.openCount} | نقد متوقع عند التسليم: {deliverySum.codExpected} {currency} | سُلّم: {deliverySum.deliveredCount} (محصّل {deliverySum.deliveredCollected}، متبقٍ {deliverySum.deliveredOutstanding} {currency})
            </h3>
            {data.deliveries.map(o => {
              const link = o.phone
                ? whatsAppLink(o.phone, data.settings.whatsappCountryCode, `مرحباً ${o.customerName}، طلبك ${o.number} من ${settings.pharmacyName || 'الصيدلية'} قيد التجهيز/التوصيل.`)
                : '';
              return (
                <div key={o.id} className="flex flex-wrap items-center gap-2 text-xs bg-slate-50 rounded-2xl p-2.5">
                  <span className="font-mono font-bold">{o.number}</span>
                  <span className="font-bold">{o.customerName}</span>
                  <span className="text-slate-500">{o.address}{o.itemsText ? ` — ${o.itemsText}` : ''}</span>
                  <span className="font-bold">{deliveryTotal(o)} {currency} | محصّل {deliveryPaid(o)} | متبقٍ {Math.max(0, Math.round((deliveryTotal(o) - deliveryPaid(o)) * 100) / 100)}</span>
                  <input className="w-24 p-1.5 text-[11px] rounded-lg border border-slate-200 bg-white font-bold" type="number" min="0" step="0.01" placeholder="دفعة محصّلة" value={deliveryPay[o.id] || ''} onChange={e => setDeliveryPay(prev => ({ ...prev, [o.id]: e.target.value }))} />
                  <button className={ghostBtnCls} onClick={() => payDelivery(o.id)}>تسجيل تحصيل</button>
                  {isAdmin && <button className="text-rose-600" title="حذف الطلب (مدير)" onClick={() => removeRecord(`طلب التوصيل ${o.number}`, prev => ({ ...prev, deliveries: prev.deliveries.filter(x => x.id !== o.id) }))}><Trash2 className="w-3.5 h-3.5" /></button>}
                  {o.courier && <span className="text-slate-500">المندوب: {o.courier}</span>}
                  <span className="flex-1" />
                  {link && <a className={ghostBtnCls} href={link} target="_blank" rel="noreferrer"><MessageCircle className="w-3.5 h-3.5" /> واتساب</a>}
                  <select
                    className="p-1.5 text-[11px] rounded-lg border border-slate-200 bg-white font-bold"
                    value={o.status}
                    onChange={e =>
                      setData(prev => ({
                        ...prev,
                        deliveries: prev.deliveries.map(x => (x.id === o.id ? { ...x, status: e.target.value as DeliveryStatus } : x)),
                      }))
                    }
                  >
                    {(Object.keys(DELIVERY_LABELS) as DeliveryStatus[]).map(s => <option key={s} value={s}>{DELIVERY_LABELS[s]}</option>)}
                  </select>
                </div>
              );
            })}
            {!data.deliveries.length && <p className="text-xs text-slate-500">لا طلبات توصيل بعد.</p>}
          </div>
        </div>
      )}

      {tab === 'health' && (
        <div className="space-y-4">
          <div className="grid md:grid-cols-2 gap-3">
            <div className={cardCls}>
              <h3 className="font-black text-sm">تسجيل قياس صحي</h3>
              <div className="grid grid-cols-2 gap-2">
                <div><span className={labelCls}>المريض المسجّل * (الربط بمعرّفه)</span><select className={inputCls} value={hPatientId} onChange={e => setHPatientId(e.target.value)}>{patientOptions}</select></div>
                <div>
                  <span className={labelCls}>نوع القياس</span>
                  <select className={inputCls} value={hType} onChange={e => setHType(e.target.value as ReadingType)}>
                    {(Object.keys(READING_LABELS) as ReadingType[]).map(t => <option key={t} value={t}>{READING_LABELS[t]}</option>)}
                  </select>
                </div>
                <div><span className={labelCls}>القيمة ({READING_UNITS[hType]})</span><input className={inputCls} type="number" step="0.1" value={hValue} onChange={e => setHValue(e.target.value)} /></div>
                {hType === 'blood_pressure' && (
                  <div><span className={labelCls}>الانبساطي</span><input className={inputCls} type="number" step="0.1" value={hSecondary} onChange={e => setHSecondary(e.target.value)} /></div>
                )}
              </div>
              <button className={btnCls} onClick={addReading}><Plus className="w-4 h-4" /> تسجيل القياس</button>
              <p className="text-[11px] text-slate-500">يُسجَّل القياس كما قِيس فقط، دون تفسير أو تشخيص.</p>
            </div>
            <div className={cardCls}>
              <h3 className="font-black text-sm">خدمة / حقنة / تطعيم</h3>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <span className={labelCls}>النوع</span>
                  <select className={inputCls} value={sKind} onChange={e => setSKind(e.target.value as ServiceKind)}>
                    {(Object.keys(SERVICE_LABELS) as ServiceKind[]).map(k => <option key={k} value={k}>{SERVICE_LABELS[k]}</option>)}
                  </select>
                </div>
                <div><span className={labelCls}>الوصف/اسم اللقاح *</span><input className={inputCls} value={sTitle} onChange={e => setSTitle(e.target.value)} /></div>
                <div><span className={labelCls}>رقم التشغيلة</span><input className={inputCls} value={sBatch} onChange={e => setSBatch(e.target.value)} /></div>
                <div><span className={labelCls}>الأجر ({currency})</span><input className={inputCls} type="number" min="0" value={sFee} onChange={e => setSFee(e.target.value)} /></div>
                <div><span className={labelCls}>موعد الجرعة التالية</span><input className={inputCls} type="date" value={sNext} onChange={e => setSNext(e.target.value)} /></div>
              </div>
              <button className={btnCls} onClick={addService}><Plus className="w-4 h-4" /> تسجيل الخدمة</button>
            </div>
          </div>
          {upcoming.length > 0 && (
            <div className="p-4 rounded-3xl bg-amber-50 border border-amber-200 space-y-1.5">
              <h3 className="font-black text-sm text-amber-900">جرعات/خدمات قادمة خلال أسبوعين</h3>
              {upcoming.map(s => (
                <div key={s.id} className="text-xs bg-white rounded-xl p-2 border border-amber-100">
                  <span className="font-bold">{s.patientName}</span> — {SERVICE_LABELS[s.kind]}: {s.title} — الموعد: {s.nextDueAt}
                </div>
              ))}
            </div>
          )}
          <div className="grid md:grid-cols-2 gap-3">
            <div className={cardCls}>
              <h3 className="font-black text-sm">آخر القياسات</h3>
              {data.readings.slice(0, 30).map(r => (
                <div key={r.id} className="flex gap-2 text-xs border-b border-slate-100 pb-1.5">
                  <span className="font-bold">{r.patientName}</span>
                  <span>{READING_LABELS[r.type]}: {r.value}{r.secondaryValue !== undefined ? `/${r.secondaryValue}` : ''} {r.unit}</span>
                  <span className="text-slate-500">{r.date}</span>
                  <span className="flex-1" />
                  {isAdmin && <button className="text-rose-600" title="حذف القياس (مدير)" onClick={() => removeRecord('هذا القياس', prev => ({ ...prev, readings: prev.readings.filter(x => x.id !== r.id) }))}><Trash2 className="w-3.5 h-3.5" /></button>}
                </div>
              ))}
              {!data.readings.length && <p className="text-xs text-slate-500">لا قياسات بعد.</p>}
            </div>
            <div className={cardCls}>
              <h3 className="font-black text-sm">آخر الخدمات</h3>
              {data.services.slice(0, 30).map(s => (
                <div key={s.id} className="flex flex-wrap gap-2 text-xs border-b border-slate-100 pb-1.5">
                  <span className="font-bold">{s.patientName}</span>
                  <span>{SERVICE_LABELS[s.kind]}: {s.title}{s.batchNumber ? ` (${s.batchNumber})` : ''}</span>
                  <span className="text-slate-500">{s.date}{s.fee ? ` — ${s.fee} ${currency}` : ''}{s.nextDueAt ? ` — التالي: ${s.nextDueAt}` : ''}</span>
                  <span className="flex-1" />
                  {isAdmin && <button className="text-rose-600" title="حذف الخدمة (مدير)" onClick={() => removeRecord('هذه الخدمة', prev => ({ ...prev, services: prev.services.filter(x => x.id !== s.id) }))}><Trash2 className="w-3.5 h-3.5" /></button>}
                </div>
              ))}
              {!data.services.length && <p className="text-xs text-slate-500">لا خدمات بعد.</p>}
            </div>
          </div>
        </div>
      )}

      {tab === 'returns' && (
        <div className="space-y-4">
          <div className={cardCls}>
            <h3 className="font-black text-sm">مستند إرجاع/تبادل جديد مع شركة</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <span className={labelCls}>الشركة * (اختيارها يربط بمعرّفها)</span>
                <select className={inputCls} value={retSupplierId} onChange={e => setRetSupplierId(e.target.value)}>
                  <option value="">— إدخال يدوي بالأسفل —</option>
                  {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                <input className={`${inputCls} mt-1`} value={retSupplier} onChange={e => setRetSupplier(e.target.value)} placeholder="أو اسم شركة يدوياً" disabled={!!retSupplierId} />
              </div>
              <div>
                <span className={labelCls}>النوع</span>
                <select className={inputCls} value={retKind} onChange={e => setRetKind(e.target.value as 'return' | 'exchange')}>
                  <option value="return">إرجاع</option>
                  <option value="exchange">تبادل</option>
                </select>
              </div>
              <div><span className={labelCls}>الدواء *</span><input className={inputCls} value={retMedicine} onChange={e => setRetMedicine(e.target.value)} list="care-medicines" /></div>
              <div><span className={labelCls}>التشغيلة</span><input className={inputCls} value={retBatch} onChange={e => setRetBatch(e.target.value)} /></div>
              <div><span className={labelCls}>تاريخ الانتهاء</span><input className={inputCls} type="date" value={retExpiry} onChange={e => setRetExpiry(e.target.value)} /></div>
              <div><span className={labelCls}>الكمية</span><input className={inputCls} type="number" min="1" value={retQty} onChange={e => setRetQty(e.target.value)} /></div>
              <div><span className={labelCls}>تكلفة العبوة</span><input className={inputCls} type="number" min="0" step="0.01" value={retCost} onChange={e => setRetCost(e.target.value)} /></div>
              <div>
                <span className={labelCls}>السبب</span>
                <select className={inputCls} value={retReason} onChange={e => setRetReason(e.target.value)}>
                  <option>قريب الانتهاء</option>
                  <option>منتهي الصلاحية</option>
                  <option>تالف</option>
                  <option>خطأ توريد</option>
                  <option>راكد — تبادل</option>
                </select>
              </div>
            </div>
            <button className={btnCls} onClick={addReturnDoc}><Plus className="w-4 h-4" /> إنشاء المستند</button>
            <p className="text-[11px] text-slate-500">
              المستند للتوثيق والمتابعة مع الشركة؛ خصم الكمية من المخزون يبقى من شاشة المخزون (مرتجعات الشركات) حتى لا يُخصم مرتين.
            </p>
          </div>
          <div className={cardCls}>
            <h3 className="font-black text-sm">المستندات</h3>
            {data.returnDocs.map(doc => (
              <div key={doc.id} className="flex flex-wrap items-center gap-2 text-xs bg-slate-50 rounded-2xl p-2.5">
                <span className="font-mono font-bold">{doc.number}</span>
                <span className="font-bold">{doc.supplierName}</span>
                <span className="text-slate-500">{doc.kind === 'exchange' ? 'تبادل' : 'إرجاع'} — {doc.date} — {doc.lines.map(l => `${l.medicineName} × ${l.quantity}`).join('، ')}</span>
                <span className="font-bold">{returnDocTotal(doc)} {currency}</span>
                <span className="flex-1" />
                <button
                  className={ghostBtnCls}
                  onClick={() => { void navigator.clipboard?.writeText(returnDocToText(doc, settings.pharmacyName)); flash('تم نسخ نص المستند'); }}
                >
                  <Copy className="w-3.5 h-3.5" /> نسخ المستند
                </button>
                {isAdmin && <button className="text-rose-600" title="حذف المستند (مدير)" onClick={() => removeRecord(`المستند ${doc.number}`, prev => ({ ...prev, returnDocs: prev.returnDocs.filter(x => x.id !== doc.id) }))}><Trash2 className="w-3.5 h-3.5" /></button>}
                <select
                  className="p-1.5 text-[11px] rounded-lg border border-slate-200 bg-white font-bold"
                  value={doc.status}
                  onChange={e =>
                    setData(prev => ({
                      ...prev,
                      returnDocs: prev.returnDocs.map(x => (x.id === doc.id ? { ...x, status: e.target.value as ReturnDocStatus } : x)),
                    }))
                  }
                >
                  {(Object.keys(RETURN_LABELS) as ReturnDocStatus[]).map(s => <option key={s} value={s}>{RETURN_LABELS[s]}</option>)}
                </select>
              </div>
            ))}
            {!data.returnDocs.length && <p className="text-xs text-slate-500">لا مستندات بعد.</p>}
          </div>
        </div>
      )}

      {tab === 'labels' && (
        <div className={cardCls}>
          <h3 className="font-black text-sm">ملصقات أسعار الرفوف</h3>
          <div className="flex flex-wrap gap-2 items-end">
            <div className="relative flex-1 min-w-52">
              <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
              <input className={`${inputCls} pr-9`} placeholder="بحث عن صنف..." value={labelSearch} onChange={e => setLabelSearch(e.target.value)} />
            </div>
            <div>
              <span className={labelCls}>نسخ لكل صنف</span>
              <input className={inputCls} type="number" min="1" max="50" value={labelCopies} onChange={e => setLabelCopies(e.target.value)} />
            </div>
            <button className={btnCls} onClick={printLabels}><Printer className="w-4 h-4" /> طباعة الملصقات ({labelIds.length})</button>
          </div>
          <div className="grid sm:grid-cols-2 md:grid-cols-3 gap-2 max-h-96 overflow-y-auto">
            {medicines
              .filter(m => !labelSearch || m.tradeName.includes(labelSearch) || (m.barcode || '').includes(labelSearch))
              .slice(0, 200)
              .map(m => (
                <label key={m.id} className="flex items-center gap-2 text-xs bg-slate-50 rounded-xl p-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={labelIds.includes(m.id)}
                    onChange={e =>
                      setLabelIds(prev => (e.target.checked ? [...prev, m.id] : prev.filter(id => id !== m.id)))
                    }
                  />
                  <span className="font-bold">{m.tradeName}</span>
                  <span className="text-slate-500">{m.sellPrice} {currency}</span>
                </label>
              ))}
          </div>
        </div>
      )}
    </div>
  );
};
