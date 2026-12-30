/**
 * أنواع «خدمات الصيدلية»: ملفات المرضى، الوصفات المتكررة، الولاء،
 * التأمين والمطالبات، التوصيل، القياسات والخدمات، ومستندات الإرجاع/التبادل.
 * كل الحقول الجديدة اختيارية حيثما أمكن حتى لا تنكسر أي بيانات قديمة،
 * وهذه البيانات تُحفظ في مفتاح تخزين مستقل (انظر pharmacyCareService).
 */

export interface PatientProfile {
  id: string;
  name: string;
  phone?: string;
  address?: string;
  /** ملاحظات عامة يكتبها الصيدلي */
  notes?: string;
  /** حساسية/تنبيه كما أفاد المريض نفسه — تسجيل فقط، لا فحص تداخلات */
  allergyNote?: string;
  insurerId?: string;
  memberNumber?: string;
  createdAt: string;
  /** أرشفة بدل الحذف عند وجود سجلات مرتبطة (لا يتيمات) */
  archivedAt?: string;
}

/** وصفة متكررة (دواء مزمن): تُعاد كل cycleDays يوماً */
export interface RefillPlan {
  id: string;
  patientId: string;
  medicineName: string;
  quantity: number;
  cycleDays: number;
  lastDispensedAt: string; // YYYY-MM-DD
  nextDueAt: string; // YYYY-MM-DD
  active: boolean;
  notes?: string;
}

export interface LoyaltyTxn {
  id: string;
  patientId: string;
  date: string; // YYYY-MM-DD
  /** موجب = كسب نقاط، سالب = استبدال */
  points: number;
  reason: string;
  amount?: number;
  /** مرجع الفاتورة/العملية — إلزامي للكسب الجديد ومنع التكرار */
  invoiceRef?: string;
}

export interface Insurer {
  id: string;
  name: string;
  /** نسبة تغطية شركة التأمين من قيمة الفاتورة (0-100) */
  coveragePercent: number;
  notes?: string;
}

export type ClaimStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'paid';

export interface InsuranceClaim {
  id: string;
  number: string; // CLM-000001
  patientId?: string;
  patientName: string;
  insurerId: string;
  insurerName: string;
  invoiceRef?: string;
  date: string; // YYYY-MM-DD
  total: number;
  insurerShare: number;
  patientShare: number;
  status: ClaimStatus;
  claimNumber?: string; // رقم المطالبة عند شركة التأمين
  submittedAt?: string;
  paidAmount?: number;
  /** آخر دفعة جزئية من شركة التأمين */
  lastPaidAt?: string;
  notes?: string;
}

export type DeliveryStatus = 'new' | 'preparing' | 'out' | 'delivered' | 'cancelled';

export interface DeliveryOrder {
  id: string;
  number: string; // DLV-000001
  patientId?: string;
  customerName: string;
  phone?: string;
  address: string;
  itemsText: string;
  amount: number;
  deliveryFee: number;
  status: DeliveryStatus;
  courier?: string;
  date: string; // YYYY-MM-DD
  /** المحصّل فعلياً (دفع جزئي) — غيابه في بيانات قديمة: المسلَّم محصّل كاملاً */
  paidAmount?: number;
  lastPaidAt?: string;
  notes?: string;
}

export type ReadingType = 'blood_pressure' | 'glucose' | 'weight' | 'temperature' | 'oxygen';

/** قياس صحي مسجَّل كما قِيس — بدون أي تفسير أو تشخيص */
export interface HealthReading {
  id: string;
  patientId?: string;
  patientName: string;
  type: ReadingType;
  value: number;
  /** القيمة الثانية لضغط الدم (الانبساطي) */
  secondaryValue?: number;
  unit: string;
  date: string; // YYYY-MM-DD
  notes?: string;
}

export type ServiceKind = 'injection' | 'vaccination' | 'measurement' | 'other';

export interface ServiceRecord {
  id: string;
  patientId?: string;
  patientName: string;
  kind: ServiceKind;
  title: string;
  batchNumber?: string;
  fee: number;
  date: string; // YYYY-MM-DD
  /** موعد الجرعة/الخدمة التالية إن وُجد */
  nextDueAt?: string;
  notes?: string;
}

export type ReturnDocKind = 'return' | 'exchange';
export type ReturnDocStatus = 'draft' | 'sent' | 'accepted' | 'credited' | 'rejected';

export interface ReturnDocLine {
  medicineName: string;
  batchNumber?: string;
  expiryDate?: string;
  quantity: number;
  unitCost: number;
  reason: string;
}

/**
 * مستند إرجاع/تبادل رسمي مع شركة: توثيق ومتابعة فقط.
 * خصم المخزون يبقى من شاشة المخزون (مرتجعات الشركات) حتى لا يُخصم مرتين.
 */
export interface ReturnDocument {
  id: string;
  number: string; // RET-000001
  supplierName: string;
  /** معرّف الشركة الثابت إن اختيرت من الكيانات */
  supplierId?: string;
  date: string; // YYYY-MM-DD
  kind: ReturnDocKind;
  status: ReturnDocStatus;
  lines: ReturnDocLine[];
  creditNoteNumber?: string;
  notes?: string;
}

export interface PharmacyCareSettings {
  /** نقاط تُكسب مقابل كل وحدة عملة من قيمة الشراء */
  pointsPerCurrency: number;
  /** قيمة النقطة الواحدة بالعملة عند الاستبدال */
  pointValue: number;
  /** كم يوماً قبل موعد إعادة الصرف يظهر التنبيه في القائمة */
  refillLeadDays: number;
  /** رمز الدولة لروابط واتساب عند إدخال رقم محلي يبدأ بصفر (مثال: 970) */
  whatsappCountryCode: string;
}

export interface PharmacyCareData {
  version: 1;
  patients: PatientProfile[];
  refills: RefillPlan[];
  loyaltyTxns: LoyaltyTxn[];
  insurers: Insurer[];
  claims: InsuranceClaim[];
  deliveries: DeliveryOrder[];
  readings: HealthReading[];
  services: ServiceRecord[];
  returnDocs: ReturnDocument[];
  settings: PharmacyCareSettings;
}
