/**
 * بيانات المزامنة متعددة الأجهزة (اختيارية لتوافق البيانات القديمة):
 * updatedAt = وقت آخر تعديل على الجهاز الذي عدّل السجل (ISO)،
 * version = عدّاد يزيد مع كل تعديل ويُستخدم لكسر التعادل عند تساوي الوقت.
 * تُختم تلقائياً عند الحفظ في AppStorage، ولا حاجة لتعيينها يدوياً في الواجهة.
 */
export interface SyncMeta {
  updatedAt?: string;
  version?: number;
}

/** أسماء مجموعات البيانات القابلة للمزامنة */
export type SyncCollectionName =
  | 'entities'
  | 'medicines'
  | 'sales'
  | 'transactions'
  | 'expenses'
  | 'purchases'
  | 'movements'
  | 'shifts'
  | 'audit';

/**
 * شاهد حذف (tombstone): يثبت أن سجلاً حُذف على جهاز ما حتى لا يعود
 * من جهاز آخر ما زال يحتفظ بنسخته. يُحفظ محلياً ويُزامَن مع Supabase.
 */
export interface SyncTombstone {
  collection: SyncCollectionName;
  recordId: string;
  deletedAt: string; // ISO
  version?: number;
}

export type EntityType = 'pharmacy' | 'company' | 'customer' | 'supplier';

export interface Entity extends SyncMeta {
  id: string;
  name: string;
  type: EntityType;
  phone: string;
  email?: string;
  address?: string;
  currentBalance: number; // positive = owes us (debit / مدين لنا), negative = we owe them (credit / دائن علينا)
  creditLimit: number;
  notes?: string;
  createdAt: string;
}

/** تشغيلة (دفعة) من دواء: كمية بتاريخ انتهاء وتكلفة خاصة بها */
export interface MedicineBatch {
  id: string;
  batchNumber: string;
  expiryDate: string; // YYYY-MM-DD
  quantity: number; // بعدد العبوات السليمة (غير المفتوحة)
  purchasePrice: number; // تكلفة العبوة الواحدة لهذه التشغيلة
  receivedAt?: string; // YYYY-MM-DD
  supplierId?: string;
}

/** وحدات صغرى سائبة من عبوة فُتحت من تشغيلة محددة */
export interface LooseBatch {
  batchId: string;
  batchNumber: string;
  expiryDate: string; // YYYY-MM-DD
  units: number;
  /** تكلفة العبوة الكاملة الأصلية (تكلفة الوحدة = unitCost ÷ unitsPerPack) */
  unitCost: number;
}

export interface Medicine extends SyncMeta {
  id: string;
  barcode: string;
  tradeName: string;
  genericName: string;
  category: string;
  unit: string;
  /**
   * حقول مجمَّعة تُحسب تلقائياً من التشغيلات (recomputeAggregates):
   * stockQuantity = مجموع العبوات السليمة، expiryDate = أقرب انتهاء لتشغيلة فيها كمية،
   * batchNumber = رقم تلك التشغيلة، purchasePrice = متوسط التكلفة المرجّح.
   */
  stockQuantity: number;
  minQuantity: number;
  purchasePrice: number;
  sellPrice: number;
  batchNumber: string;
  expiryDate: string; // YYYY-MM-DD
  manufacturer: string;
  /** التشغيلات. إن غابت (بيانات قديمة) تُنشأ تلقائياً من الحقول أعلاه. */
  batches?: MedicineBatch[];
  dosageForm?: string; // أقراص، شراب، حقن، كريم...
  strength?: string; // 500mg
  requiresPrescription?: boolean;
  isControlled?: boolean; // دواء خاضع للرقابة
  /** وحدات البيع: عدد الوحدات الصغرى في العبوة (مثلاً 3 أشرطة أو 30 حبة). 1 = لا بيع بالتجزئة */
  unitsPerPack?: number;
  subUnitName?: string; // شريط / حبة / أمبولة
  subUnitPrice?: number; // سعر الوحدة الصغرى (إن غاب يُحسب sellPrice ÷ unitsPerPack)
  /** وحدات صغرى متبقية من عبوة مفتوحة (مجموع looseBatches، يُزامَن تلقائياً) */
  looseUnits?: number;
  /** السائب مرتبط بتشغيلته الأصلية: انتهاء وتكلفة كل جزء على حدة */
  looseBatches?: LooseBatch[];
  /** حد أدنى لسعر البيع (اختياري) */
  minSellPrice?: number;
}

/** كيف جاء الصرف من التشغيلات (FEFO) */
export interface BatchAllocation {
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  packs: number; // عبوات سليمة مصروفة من هذه التشغيلة
  units: number; // وحدات صغرى مصروفة (من عبوات فُتحت أو متبقّية)
  unitCost: number; // تكلفة العبوة الواحدة
}

export interface InvoiceItem {
  medicineId: string;
  medicineName: string;
  quantity: number; // بعدد الوحدات المحددة في saleUnit
  unitPrice: number;
  subtotal: number;
  /** 'pack' (افتراضي) أو 'sub' (وحدة صغرى: شريط/حبة) */
  saleUnit?: 'pack' | 'sub';
  /** تكلفة الصنف وقت البيع (لحساب أرباح دقيقة لا تتغير بتغيّر سعر الشراء لاحقاً) */
  lineCost?: number;
  allocations?: BatchAllocation[];
  /** طريقة الاستعمال (تُطبع على ملصق الصرف) */
  directions?: string;
  /** كمية مُرجعة من هذا السطر حتى الآن (بنفس وحدة البيع) لمنع المرتجع المكرر/الزائد */
  returnedQuantity?: number;
}

/** سطر في مرتجع زبون */
export interface SaleReturnLine {
  medicineId: string;
  medicineName: string;
  saleUnit: 'pack' | 'sub';
  quantity: number;
  /** قيمة المرتجع للزبون (بعد الخصم والضريبة تناسبياً) */
  amount: number;
  /** تكلفة المرتجع المعكوسة */
  cost: number;
}

/** مرتجع زبون / إلغاء جزئي أو كلي لفاتورة بيع */
export interface SaleReturn {
  id: string;
  date: string;
  items: SaleReturnLine[];
  totalAmount: number;
  /** نقد أُعيد من الدرج فعلاً */
  cashRefund: number;
  /** جزء خفّض دين الزبون بدل النقد */
  debtReduction: number;
  /** جزء أُعيد بغير النقد (بطاقة/تحويل) فلا يمس الدرج */
  otherRefund: number;
  actor: string;
  reason?: string;
  shiftId?: string;
}

/** بيانات الوصفة لأدوية الوصفة/الخاضعة للرقابة */
export interface PrescriptionInfo {
  patientName: string;
  doctorName: string;
  prescriptionNumber?: string;
  patientId?: string;
}

export type PaymentStatus = 'paid' | 'partial' | 'unpaid';
export type PaymentMethod = 'cash' | 'credit' | 'card';

export interface SaleInvoice extends SyncMeta {
  id: string;
  invoiceNumber: string;
  date: string;
  entityId?: string; // if sold on credit or to specific pharmacy/customer
  entityName?: string;
  items: InvoiceItem[];
  totalAmount: number;
  discount: number;
  tax: number;
  finalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  cashierName: string;
  notes?: string;
  prescription?: PrescriptionInfo;
  shiftId?: string;
  /** المبلغ المُرجَع للزبون (الباقي) */
  changeGiven?: number;
  /** الجزء النقدي من المدفوع (للدفع المختلط نقد+بطاقة)؛ غيابه = حسب paymentMethod */
  cashAmount?: number;
  /** الجزء غير النقدي من المدفوع (بطاقة/تحويل) */
  cardAmount?: number;
  status?: 'completed' | 'partially_returned' | 'returned' | 'cancelled';
  returns?: SaleReturn[];
}

export type TransactionType = 'invoice' | 'purchase' | 'payment_in' | 'payment_out' | 'return';
export type TransactionDirection = 'debit' | 'credit';

export interface FinancialTransaction extends SyncMeta {
  id: string;
  entityId: string;
  entityName: string;
  date: string;
  amount: number;
  type: TransactionType;
  direction: TransactionDirection; // 'debit' increases debt to us, 'credit' decreases or represents payment
  balanceAfter: number;
  referenceNumber: string;
  note: string;
  recordedBy: string;
  /** الوردية التي حدثت فيها الحركة (إن وُجدت) لحساب درج النقد */
  shiftId?: string;
  /**
   * أثر الحركة على درج النقد بإشارة: موجب = دخل الدرج (تحصيل دين نقداً)،
   * سالب = خرج (دفع لشركة نقداً). غيابه في الحركات القديمة = يُستنتج من النوع.
   */
  cashEffect?: number;
}

export interface Expense extends SyncMeta {
  id: string;
  title: string;
  category: 'rent' | 'electricity' | 'salaries' | 'supplies' | 'cleaning' | 'maintenance' | 'other';
  amount: number;
  date: string;
  notes?: string;
  recordedBy: string;
  /** طريقة دفع المصروف؛ غيابها في القديم = نقدي (كما كان يُفترض) */
  paymentMethod?: 'cash' | 'card' | 'bank';
  shiftId?: string;
}

export type UserRole = 'admin' | 'pharmacist' | 'accountant' | 'super_admin';

export type LicensePlan = 'trial' | 'monthly' | 'quarterly' | 'biannual' | 'annual' | 'lifetime';

export interface LicenseInfo {
  isActivated: boolean;
  licenseKey: string;
  planType: LicensePlan;
  startDate: string;
  expiryDate: string; // YYYY-MM-DD or 'lifetime'
  pharmacyName: string;
  clientName: string;
  clientPhone: string;
  notes?: string;
  activatedBy: string;
}

export interface AppSettings extends SyncMeta {
  pharmacyName: string;
  ownerName: string;
  phone: string;
  address: string;
  currency: string;
  taxRate: number;
  pincode?: string;
  superAdminPin?: string;
  pincodeHash?: string;
  pincodeSalt?: string;
  adminUsername?: string;
  adminPasswordHash?: string;
  adminPasswordSalt?: string;
  superAdminPinHash?: string;
  superAdminPinSalt?: string;
  isPinRequired: boolean;
  isSetupCompleted?: boolean;
  sessionTimeoutMinutes?: number;
  designerName: string;
  designerPhone: string;
  designerEmail: string;
  license: LicenseInfo;
  /** رقم ترخيص الصيدلية ورقمها الضريبي (يظهران على الإيصال) */
  pharmacyLicenseNumber?: string;
  taxNumber?: string;
  /** أقصى خصم (٪) يستطيعه الصيدلي/الكاشير. المدير بلا حد. */
  maxDiscountPercent?: number;
  /** عدد الأيام لاعتبار الدواء «قريب الانتهاء» */
  nearExpiryDays?: number;
  /** سطر ختامي يظهر أسفل الإيصال */
  receiptFooter?: string;
}

/** فاتورة شراء من شركة/مورّد: تُدخل المخزون كتشغيلات وتسجّل الدين */
export interface PurchaseLine {
  medicineId: string;
  medicineName: string;
  batchNumber: string;
  expiryDate: string;
  quantity: number; // عبوات مشتراة
  bonusQuantity: number; // عبوات مجانية (بونص)
  unitCost: number; // سعر العبوة قبل الخصم
  lineTotal: number;
}

export interface PurchaseInvoice extends SyncMeta {
  id: string;
  number: string; // PUR-000001
  supplierId: string;
  supplierName: string;
  supplierInvoiceNumber?: string;
  date: string; // YYYY-MM-DD
  dueDate?: string;
  lines: PurchaseLine[];
  subtotal: number;
  discountPercent: number;
  discountAmount: number;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  recordedBy: string;
  notes?: string;
}

export type MovementType =
  | 'sale'
  | 'purchase'
  | 'bonus'
  | 'supplier_return'
  | 'customer_return'
  | 'adjustment'
  | 'stocktake'
  | 'write_off'
  | 'initial';

/** سجل حركة المخزون: كل تغيير في الكمية يُسجَّل هنا للتدقيق */
export interface StockMovement extends SyncMeta {
  id: string;
  date: string; // ISO
  medicineId: string;
  medicineName: string;
  type: MovementType;
  /** تغيّر العبوات (سالب = خروج) */
  packsDelta: number;
  /** تغيّر الوحدات الصغرى السائبة */
  unitsDelta?: number;
  batchNumber?: string;
  reference?: string; // رقم فاتورة بيع/شراء...
  note?: string;
  recordedBy: string;
  /** قيمة التكلفة لهذه الحركة (للإتلاف/نقص الجرد/المرتجع) لحساب الربح الصافي */
  costValue?: number;
}

export interface Shift extends SyncMeta {
  id: string;
  cashierName: string;
  openedAt: string; // ISO
  openingCash: number;
  closedAt?: string;
  countedCash?: number;
  expectedCash?: number;
  difference?: number;
  notes?: string;
  /** تفصيل معادلة الدرج عند الإغلاق (للتدقيق) */
  cashBreakdown?: ShiftCashBreakdown;
}

/** معادلة درج النقد الكاملة لوردية */
export interface ShiftCashBreakdown {
  openingCash: number;
  cashSales: number;
  cashRefunds: number;
  cashExpenses: number;
  debtCollections: number;
  supplierPayments: number;
  otherCashIn: number;
  otherCashOut: number;
  expectedCash: number;
}

export interface AuditEntry extends SyncMeta {
  id: string;
  date: string;
  actor: string;
  action: string;
  detail: string;
}

