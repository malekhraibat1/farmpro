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
import type { AppSettings, SyncCollectionName, SyncTombstone } from '../types';

export interface SyncRecord {
  id: string;
  updatedAt?: string;
  version?: number;
}

/** طابع زمني صفري للسجلات القديمة التي لا نعرف وقت تعديلها */
export const EPOCH_ISO = '1970-01-01T00:00:00.000Z';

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
  const { updatedAt: _u, version: _v, ...rest } = record as Record<string, unknown>;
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
  remote: T[]
): { merged: T[]; stats: MergeStats } {
  const stats = emptyStats();
  const byId = new Map<string, T>();
  for (const record of ensureSyncMeta(local || [])) {
    if (record && typeof record.id === 'string') byId.set(record.id, record);
  }
  const localIds = new Set(byId.keys());
  const remoteIds = new Set<string>();
  for (const record of ensureSyncMeta(remote || [])) {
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
export function mergeTombstones(a: SyncTombstone[], b: SyncTombstone[]): SyncTombstone[] {
  const byKey = new Map<string, SyncTombstone>();
  for (const tomb of [...(a || []), ...(b || [])]) {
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
  remoteTombstones: SyncTombstone[]
): { visible: T[]; tombstones: SyncTombstone[]; stats: MergeStats } {
  const { merged, stats } = mergeRecords(local, remote);
  const allTombstones = mergeTombstones(localTombstones, remoteTombstones);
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
 * لا تُرفع أبداً رموز PIN ولا تجزئات كلمات المرور ولا الترخيص:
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
    'isPinRequired',
    'sessionTimeoutMinutes',
    'designerName',
    'designerPhone',
    'designerEmail',
    'pharmacyLicenseNumber',
    'taxNumber',
    'maxDiscountPercent',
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
  remotePublic: Record<string, unknown> | null | undefined
): AppSettings {
  if (!remotePublic || typeof remotePublic !== 'object') return local;
  const remoteTime = parseTime(remotePublic.updatedAt);
  const localTime = parseTime(local.updatedAt);
  const remoteWins =
    !Number.isNaN(remoteTime) &&
    (Number.isNaN(localTime) || remoteTime > localTime ||
      (remoteTime === localTime &&
        (typeof remotePublic.version === 'number' ? remotePublic.version : 1) > (local.version || 1)));
  if (!remoteWins) return local;
  const clean = sanitizeSettingsForSync(remotePublic as unknown as AppSettings);
  return { ...local, ...(clean as Partial<AppSettings>) };
}
