/**
 * منطق دمج المزامنة متعددة الأجهزة (دوال نقية، بلا تخزين ولا شبكة).
 *
 * القاعدة: الدمج على مستوى السجل لا المجموعة كلها. لكل معرّف يفوز
 * السجل الأحدث (updatedAt، ثم version الأعلى عند تساوي الوقت، ثم
 * مقارنة محتوى حتمية حتى يصل الجهازان للنتيجة نفسها مهما كان الترتيب).
 * السجلات الموجودة على جهاز واحد فقط تبقى، فلا يضيع عمل دون إنترنت.
 * الحذف ينتقل عبر شواهد الحذف (tombstones): الشاهد الأحدث من السجل
 * يحذفه، والسجل المعدَّل بعد الحذف يبقى ويُلغي الشاهد.
 */
import type {
  AppSettings, Entity, FinancialTransaction, Medicine, PurchaseInvoice,
  StockMovement, SyncCollectionName, SyncTombstone,
} from '../types';

export interface SyncRecord {
  id: string;
  updatedAt?: string;
  version?: number;
}

/** طابع زمني صفري للسجلات القديمة التي لا نعرف وقت تعديلها */
export const EPOCH_ISO = '1970-01-01T00:00:00.000Z';

/** أقصى انحراف ساعة مقبول قبل اعتبار الطابع مستقبلياً مسموماً */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * قصّ الطابع المستقبلي البعيد إلى وقت الاستلام: ساعة جهاز مضبوطة
 * خطأً لعام قادم كانت ستفوز على كل تعديل حقيقي للأبد. القصّ عند
 * الاستلام (لا عند المقارنة) حتى يستطيع تعديل لاحق حقيقي الفوز.
 * الانحراف الصغير (دقائق) يبقى كما هو.
 */
export function clampFutureStamp(iso: string | undefined, nowMs: number = Date.now()): string | undefined {
  const t = parseTime(iso);
  if (Number.isNaN(t)) return iso;
  return t > nowMs + MAX_FUTURE_SKEW_MS ? new Date(nowMs).toISOString() : iso;
}

export function clampRecordStamp<T extends SyncRecord>(record: T, nowMs: number = Date.now()): T {
  const clamped = clampFutureStamp(record.updatedAt, nowMs);
  return clamped === record.updatedAt ? record : { ...record, updatedAt: clamped };
}

export function clampTombstoneStamp(tomb: SyncTombstone, nowMs: number = Date.now()): SyncTombstone {
  const clamped = clampFutureStamp(tomb.deletedAt, nowMs);
  return clamped === tomb.deletedAt ? tomb : { ...tomb, deletedAt: clamped || tomb.deletedAt };
}

function parseTime(value: unknown): number {
  if (typeof value !== 'string' || !value) return NaN;
  // صيغ محلية مثل "2026-10-15 10:00" أو تاريخ فقط "2026-10-15"
  const normalized = value.includes('T') ? value : value.replace(' ', 'T');
  const t = Date.parse(normalized);
  return Number.isNaN(t) ? NaN : t;
}

/**
 * وقت آخر تعديل معروف للسجل. للسجلات القديمة بلا updatedAt نستنتج
 * وقتاً تقريبياً من حقول التاريخ الأصلية (date/createdAt/openedAt...)
 * حتى لا تتغلب نسخة قديمة على تعديل أحدث من جهاز آخر، وإن غاب كل
 * شيء فالوقت صفر: أي نسخة مختومة تفوز، لكن السجل لا يُحذف أبداً
 * لمجرد غياب الطابع (الدمج اتحاد، لا استبدال).
 */
export function recordTime(record: SyncRecord): number {
  const stamped = parseTime(record.updatedAt);
  if (!Number.isNaN(stamped)) return stamped;
  const anyRec = record as unknown as Record<string, unknown>;
  for (const field of ['date', 'createdAt', 'openedAt', 'closedAt']) {
    const t = parseTime(anyRec[field]);
    if (!Number.isNaN(t)) return t;
  }
  return 0;
}

/** يملأ updatedAt/version الناقصين دون تغيير السجلات المختومة */
export function ensureSyncMeta<T extends SyncRecord>(list: T[]): T[] {
  return (list || []).map((record) => {
    if (record.updatedAt && typeof record.version === 'number') return record;
    const t = recordTime(record);
    return {
      ...record,
      updatedAt: record.updatedAt || (t > 0 ? new Date(t).toISOString() : EPOCH_ISO),
      version: typeof record.version === 'number' ? record.version : 1,
    };
  });
}

/** يختم سجلاً كأنه عُدّل الآن (يزيد version) */
export function stampRecord<T extends SyncRecord>(record: T, nowIso: string = new Date().toISOString()): T {
  return { ...record, updatedAt: nowIso, version: (record.version || 1) + 1 };
}

export function stampRecords<T extends SyncRecord>(list: T[], nowIso: string = new Date().toISOString()): T[] {
  return (list || []).map((record) => stampRecord(record, nowIso));
}

/** JSON بمفاتيح مرتبة: مقارنة محتوى لا تتأثر بترتيب الحقول بين الأجهزة */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** محتوى السجل دون بيانات المزامنة، لمعرفة هل تغيّر فعلاً */
export function contentOf(record: SyncRecord): string {
  const { updatedAt: _u, version: _v, ...rest } = record as unknown as Record<string, unknown>;
  return stableStringify(rest);
}

export function sameContent(a: SyncRecord, b: SyncRecord): boolean {
  return contentOf(a) === contentOf(b);
}

/**
 * مقارنة نسختين من السجل نفسه: موجب إن كانت a هي الفائزة.
 * الوقت ثم الإصدار ثم المحتوى (حتمي ومتماثل: لا يعتمد على أيّهما
 * «محلي» وأيّهما «بعيد»، فيتقارب الجهازان للنتيجة نفسها).
 */
export function compareRecords<T extends SyncRecord>(a: T, b: T): number {
  const dt = recordTime(a) - recordTime(b);
  if (dt !== 0) return dt;
  const dv = (a.version || 1) - (b.version || 1);
  if (dv !== 0) return dv;
  const ca = contentOf(a);
  const cb = contentOf(b);
  if (ca === cb) return 0;
  return ca > cb ? 1 : -1;
}

export interface MergeStats {
  /** سجلات موجودة في الطرفين بمحتوى مختلف (تعارض حقيقي حُسم بالأحدث) */
  conflicts: number;
  onlyLocal: number;
  onlyRemote: number;
  /** سجلات حذفها شاهد حذف أحدث منها */
  deleted: number;
}

const emptyStats = (): MergeStats => ({ conflicts: 0, onlyLocal: 0, onlyRemote: 0, deleted: 0 });

/** دمج قائمتين بالاتحاد: الأحدث يفوز لكل سجل، ولا يُفقد سجل من أي طرف */
export function mergeRecords<T extends SyncRecord>(
  local: T[],
  remote: T[],
  nowMs: number = Date.now()
): { merged: T[]; stats: MergeStats } {
  const stats = emptyStats();
  const byId = new Map<string, T>();
  for (const record of ensureSyncMeta(local || []).map((r) => clampRecordStamp(r, nowMs))) {
    if (record && typeof record.id === 'string') byId.set(record.id, record);
  }
  const localIds = new Set(byId.keys());
  const remoteIds = new Set<string>();
  for (const record of ensureSyncMeta(remote || []).map((r) => clampRecordStamp(r, nowMs))) {
    if (record && typeof record.id === 'string') remoteIds.add(record.id);
    if (!record || typeof record.id !== 'string') continue;
    const existing = byId.get(record.id);
    if (!existing) {
      byId.set(record.id, record);
      stats.onlyRemote++;
      continue;
    }
    if (!sameContent(existing, record)) stats.conflicts++;
    if (compareRecords(record, existing) > 0) byId.set(record.id, record);
  }
  for (const id of localIds) {
    if (!remoteIds.has(id)) stats.onlyLocal++;
  }
  return { merged: Array.from(byId.values()), stats };
}

/** دمج شواهد الحذف: لكل (مجموعة، سجل) يبقى الشاهد الأحدث */
export function mergeTombstones(a: SyncTombstone[], b: SyncTombstone[], nowMs: number = Date.now()): SyncTombstone[] {
  const byKey = new Map<string, SyncTombstone>();
  for (const tomb of [...(a || []), ...(b || [])].map((t) => (t ? clampTombstoneStamp(t, nowMs) : t))) {
    if (!tomb || !tomb.collection || !tomb.recordId || !tomb.deletedAt) continue;
    const key = `${tomb.collection}:${tomb.recordId}`;
    const existing = byKey.get(key);
    if (!existing || parseTime(tomb.deletedAt) > parseTime(existing.deletedAt)) {
      byKey.set(key, tomb);
    }
  }
  return Array.from(byKey.values());
}

/**
 * دمج مجموعة واحدة مع شواهد حذفها (المحلية والبعيدة معاً).
 * الشاهد الأحدث من السجل (أو المساوي له وقتاً وإصداراً) يحذفه،
 * والسجل المعدَّل بعد الحذف يبقى ويُلغى شاهده حتى لا يحذفه لاحقاً.
 */
export function mergeWithTombstones<T extends SyncRecord>(
  collection: SyncCollectionName,
  local: T[],
  remote: T[],
  localTombstones: SyncTombstone[],
  remoteTombstones: SyncTombstone[],
  nowMs: number = Date.now()
): { visible: T[]; tombstones: SyncTombstone[]; stats: MergeStats } {
  const { merged, stats } = mergeRecords(local, remote, nowMs);
  const allTombstones = mergeTombstones(localTombstones, remoteTombstones, nowMs);
  const mine = new Map<string, SyncTombstone>();
  const others: SyncTombstone[] = [];
  for (const tomb of allTombstones) {
    if (tomb.collection === collection) mine.set(tomb.recordId, tomb);
    else others.push(tomb);
  }
  const visible: T[] = [];
  const surviving: SyncTombstone[] = [...others];
  const seen = new Set<string>();
  for (const record of merged) {
    seen.add(record.id);
    const tomb = mine.get(record.id);
    if (!tomb) {
      visible.push(record);
      continue;
    }
    const deletedTime = parseTime(tomb.deletedAt) || 0;
    const recordWins =
      recordTime(record) > deletedTime ||
      (recordTime(record) === deletedTime && (record.version || 1) > (tomb.version || 1));
    if (recordWins) {
      visible.push(record); // عُدّل بعد الحذف: يبقى ويُلغى الشاهد
    } else {
      surviving.push(tomb);
      stats.deleted++;
    }
  }
  // شواهد لسجلات غير موجودة أصلاً في أي طرف تبقى، حتى تحذف النسخة
  // إن ظهرت لاحقاً من جهاز كان دون إنترنت وقت الحذف.
  for (const [recordId, tomb] of mine) {
    if (!seen.has(recordId)) surviving.push(tomb);
  }
  return { visible, tombstones: surviving, stats };
}

/**
 * إعدادات آمنة للمزامنة: بيانات الصيدلية العامة فقط.
 * لا تُرفع أبداً رموز PIN ولا تجزئات كلمات المرور ولا الترخيص،
 * ولا إعدادات أمنية لكل جهاز (isPinRequired/مهلة الجلسة/حد الخصم):
 * جهاز بلا PIN لا يجب أن يطفئ حماية جهاز آخر عبر المزامنة.
 * تبقى على الجهاز (والترخيص الخادمي في جدول licenses المنفصل).
 */
export function sanitizeSettingsForSync(settings: AppSettings): Record<string, unknown> {
  const s = settings as unknown as Record<string, unknown>;
  const allowed = [
    'pharmacyName',
    'ownerName',
    'phone',
    'address',
    'currency',
    'taxRate',
    'designerName',
    'designerPhone',
    'designerEmail',
    'pharmacyLicenseNumber',
    'taxNumber',
    'nearExpiryDays',
    'receiptFooter',
    'updatedAt',
    'version',
  ];
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (s[key] !== undefined) out[key] = s[key];
  }
  return out;
}

/**
 * دمج الإعدادات: الأحدث (updatedAt) يفوز للحقول العامة، لكن أسرار
 * الجهاز المحلي (PIN/كلمات المرور/الترخيص المحلي) لا تُستبدل أبداً
 * بما يأتي من السحابة، لأنها لا تُرفع أصلاً.
 */
export function mergeSettings(
  local: AppSettings,
  remotePublic: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now()
): AppSettings {
  if (!remotePublic || typeof remotePublic !== 'object') return local;
  const clampedRemote = {
    ...remotePublic,
    updatedAt: clampFutureStamp(
      typeof remotePublic.updatedAt === 'string' ? remotePublic.updatedAt : undefined,
      nowMs
    ),
  };
  const remoteTime = parseTime(clampedRemote.updatedAt);
  const localTime = parseTime(local.updatedAt);
  const remoteWins =
    !Number.isNaN(remoteTime) &&
    (Number.isNaN(localTime) || remoteTime > localTime ||
      (remoteTime === localTime &&
        (typeof remotePublic.version === 'number' ? remotePublic.version : 1) > (local.version || 1)));
  if (!remoteWins) return local;
  const clean = sanitizeSettingsForSync(clampedRemote as unknown as AppSettings);
  return { ...local, ...(clean as Partial<AppSettings>) };
}

/* ---------- اتساق عبر المجموعات بعد الدمج ---------- */

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * إعادة اشتقاق أرصدة الحسابات من دفتر الحركات المدمج.
 * المشكلة: حركتان ماليتان على جهازين تُدمجان كلتاهما، لكن رصيد
 * الحساب سجل واحد يفوز أحدثه فيعكس حركة واحدة فقط. الحل: الرصيد
 * = رصيد افتتاحي + مجموع الحركات الموقّعة (مدين +، دائن -).
 * الافتتاحي يُستنتج من كل طرف (رصيده - مجموع حركاته)؛ الطرفان
 * يتفقان عادة لأنهما انطلقا من الرصيد نفسه، وعند الاختلاف يؤخذ
 * افتتاحي الطرف صاحب سجل الحساب الأحدث. لا يُعاد ختم الحساب:
 * هذا تصحيح مشتق لا تعديل مستخدم، فلا يتغلب على تعديل جهاز ثالث.
 */
export function reconcileEntityBalances(
  localEntities: Entity[],
  remoteEntities: Entity[],
  mergedEntities: Entity[],
  localTx: FinancialTransaction[],
  remoteTx: FinancialTransaction[],
  mergedTx: FinancialTransaction[]
): Entity[] {
  const signedSum = (txs: FinancialTransaction[], entityId: string): number =>
    (txs || [])
      .filter((t) => t && t.entityId === entityId)
      .reduce((sum, t) => sum + (t.direction === 'debit' ? t.amount || 0 : -(t.amount || 0)), 0);
  const byId = (list: Entity[]) => new Map((list || []).filter((e) => e?.id).map((e) => [e.id, e]));
  const localById = byId(localEntities);
  const remoteById = byId(remoteEntities);
  return (mergedEntities || []).map((entity) => {
    const mergedSum = signedSum(mergedTx, entity.id);
    const hasTx = (mergedTx || []).some((t) => t && t.entityId === entity.id);
    if (!hasTx) return entity;
    const openings: Array<{ opening: number; time: number }> = [];
    const local = localById.get(entity.id);
    if (local) openings.push({ opening: round2((local.currentBalance || 0) - signedSum(localTx, entity.id)), time: recordTime(local) });
    const remote = remoteById.get(entity.id);
    if (remote) openings.push({ opening: round2((remote.currentBalance || 0) - signedSum(remoteTx, entity.id)), time: recordTime(remote) });
    if (!openings.length) return entity;
    const opening = openings.sort((a, b) => b.time - a.time)[0].opening;
    const balance = round2(opening + mergedSum);
    return balance === round2(entity.currentBalance || 0)
      ? entity
      : { ...entity, currentBalance: balance };
  });
}

/**
 * إعادة اشتقاق كمية الدواء من حركات المخزون المدمجة (نفس فكرة
 * الأرصدة): بيع على جهاز وبيع/تعديل سعر على آخر، فيبقى البيعان
 * وسجل الدواء الفائز يعكس واحداً فقط. الكمية المستهدفة = افتتاحي
 * مستنتج من كل طرف + مجموع packsDelta/unitsDelta المدمج، وتُضبط
 * التشغيلات FEFO للوصول إليها دون إعادة ختم الدواء.
 * حدّ صريح: بيعان دون إنترنت تجاوزا المخزون معاً لا يمكن منعهما
 * ذرّياً بلا دالة خادمية؛ الكمية تُقصّ عند صفر وتُعدّ عدم اتساق
 * يجب أن يراجعه المستخدم من حركات المخزون.
 */
export function reconcileMedicineStock(
  localMeds: Medicine[],
  remoteMeds: Medicine[],
  mergedMeds: Medicine[],
  localMov: StockMovement[],
  remoteMov: StockMovement[],
  mergedMov: StockMovement[],
  mergedPurchases: PurchaseInvoice[] = []
): { medicines: Medicine[]; inconsistencies: number } {
  let inconsistencies = 0;
  const sums = (movs: StockMovement[], medId: string) =>
    (movs || [])
      .filter((m) => m && m.medicineId === medId)
      .reduce(
        (acc, m) => ({ packs: acc.packs + (m.packsDelta || 0), units: acc.units + (m.unitsDelta || 0) }),
        { packs: 0, units: 0 }
      );
  const byId = (list: Medicine[]) => new Map((list || []).filter((m) => m?.id).map((m) => [m.id, m]));
  const localById = byId(localMeds);
  const remoteById = byId(remoteMeds);

  const medicines = (mergedMeds || []).map((med) => {
    const mergedSum = sums(mergedMov, med.id);
    const hasMov = (mergedMov || []).some((m) => m && m.medicineId === med.id);
    if (!hasMov) return med;
    const openings: Array<{ packs: number; units: number; time: number }> = [];
    const local = localById.get(med.id);
    if (local) {
      const s = sums(localMov, med.id);
      openings.push({ packs: (local.stockQuantity || 0) - s.packs, units: (local.looseUnits || 0) - s.units, time: recordTime(local) });
    }
    const remote = remoteById.get(med.id);
    if (remote) {
      const s = sums(remoteMov, med.id);
      openings.push({ packs: (remote.stockQuantity || 0) - s.packs, units: (remote.looseUnits || 0) - s.units, time: recordTime(remote) });
    }
    if (!openings.length) return med;
    const opening = openings.sort((a, b) => b.time - a.time)[0];
    let targetPacks = opening.packs + mergedSum.packs;
    let targetLoose = opening.units + mergedSum.units;
    if (targetPacks < 0 || targetLoose < 0) inconsistencies++;
    targetPacks = Math.max(0, Math.floor(targetPacks));
    targetLoose = Math.max(0, Math.floor(targetLoose));
    const currentPacks = (med.batches || []).reduce((s, b) => s + Math.max(0, Math.floor(b.quantity || 0)), 0);
    if (targetPacks === currentPacks && targetLoose === (med.looseUnits || 0)) {
      return med.stockQuantity === targetPacks ? med : { ...med, stockQuantity: targetPacks };
    }
    const batches = (med.batches || []).map((b) => ({ ...b }));
    let delta = targetPacks - currentPacks;
    if (delta < 0) {
      // خصم FEFO: الأقرب انتهاءً أولاً
      const order = [...batches].sort((a, b) => (a.expiryDate || '').localeCompare(b.expiryDate || ''));
      for (const batch of order) {
        if (delta >= 0) break;
        const take = Math.min(Math.max(0, Math.floor(batch.quantity || 0)), -delta);
        batch.quantity -= take;
        delta += take;
      }
      if (delta < 0) inconsistencies++;
    } else if (delta > 0) {
      // زيادة (شراء من جهاز آخر): فضّل تشغيلة الشراء نفسها إن عُرفت
      const purchaseMov = [...(mergedMov || [])]
        .filter((m) => m.medicineId === med.id && (m.packsDelta || 0) > 0 && m.batchNumber)
        .sort((a, b) => recordTime(b) - recordTime(a))[0];
      const line = purchaseMov
        ? (mergedPurchases || [])
            .flatMap((p) => p.lines || [])
            .find((l) => l.medicineId === med.id && l.batchNumber === purchaseMov.batchNumber)
        : undefined;
      const existing = purchaseMov
        ? batches.find((b) => b.batchNumber === purchaseMov.batchNumber && (!line || b.expiryDate === line.expiryDate))
        : undefined;
      if (existing) {
        existing.quantity += delta;
      } else if (purchaseMov?.batchNumber) {
        batches.push({
          id: `bat-reconcile-${med.id}-${purchaseMov.batchNumber}`,
          batchNumber: purchaseMov.batchNumber,
          expiryDate: line?.expiryDate || med.expiryDate || '2099-12-31',
          quantity: delta,
          purchasePrice: line?.unitCost ?? med.purchasePrice ?? 0,
          receivedAt: purchaseMov.date ? String(purchaseMov.date).slice(0, 10) : undefined,
        });
      } else if (batches.length) {
        const first = [...batches].sort((a, b) => (a.expiryDate || '').localeCompare(b.expiryDate || ''))[0];
        first.quantity += delta;
      } else {
        batches.push({
          id: `bat-reconcile-${med.id}`,
          batchNumber: med.batchNumber || 'تسوية مزامنة',
          expiryDate: med.expiryDate || '2099-12-31',
          quantity: delta,
          purchasePrice: med.purchasePrice ?? 0,
        });
      }
    }
    const stockQuantity = batches.reduce((s, b) => s + Math.max(0, Math.floor(b.quantity || 0)), 0);
    return { ...med, batches, stockQuantity, looseUnits: targetLoose };
  });
  return { medicines, inconsistencies };
}

/* ---------- رفع مشروط وحذف آمن ---------- */

export interface ConditionalPushPlan<T extends SyncRecord> {
  insert: T[];
  /** تحديث مشروط بأن صف الخادم ما زال كما جُلب (نفس الطابع/الإصدار) */
  update: Array<{ record: T; fetched: T }>;
  skip: number;
}

/**
 * خطة رفع لا تكتب فوق أحدث على الخادم: غير الموجود يُدرج، والمختلف
 * عن المجلب يُحدَّث بشرط تطابق طابع/إصدار المجلب (يتحقق الخادم)،
 * والمطابق تماماً يُتخطى. إن تغيّر الصف بعد الجلب فشل الشرط
 * فيُعاد الجلب والدمج والمحاولة بدل المحو.
 */
export function planConditionalPush<T extends SyncRecord>(fetched: T[], merged: T[]): ConditionalPushPlan<T> {
  const fetchedById = new Map((fetched || []).filter((r) => r?.id).map((r) => [r.id, r]));
  const plan: ConditionalPushPlan<T> = { insert: [], update: [], skip: 0 };
  for (const record of merged || []) {
    if (!record?.id) continue;
    const server = fetchedById.get(record.id);
    if (!server) {
      plan.insert.push(record);
    } else if (
      sameContent(server, record) &&
      (server.updatedAt || '') === (record.updatedAt || '') &&
      (server.version || 1) === (record.version || 1)
    ) {
      plan.skip++;
    } else {
      plan.update.push({ record, fetched: server });
    }
  }
  return plan;
}

/**
 * حذف صف خادم بشاهد حذف فقط إن كان الصف المجلب هو نفسه الذي غطّاه
 * الشاهد (طابعه/إصداره لا يتجاوزان الشاهد). صف عُدّل أو أُنشئ بعد
 * الجلب لا يُحذف أعمى؛ الشاهد يبقى ويحسم الدمج التالي.
 */
export function shouldDeleteServerRecord<T extends SyncRecord>(
  tomb: SyncTombstone,
  fetched: T | undefined
): boolean {
  if (!fetched) return false;
  const deletedTime = parseTime(tomb.deletedAt) || 0;
  return (
    recordTime(fetched) < deletedTime ||
    (recordTime(fetched) === deletedTime && (fetched.version || 1) <= (tomb.version || 1))
  );
}
