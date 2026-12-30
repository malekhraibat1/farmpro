import {
  clearCareData,
  loadCareDataResult,
  saveCareData,
  validateCareData,
} from './pharmacyCareService';
import {
  Entity,
  Medicine,
  SaleInvoice,
  FinancialTransaction,
  Expense,
  AppSettings,
  UserRole,
  PurchaseInvoice,
  StockMovement,
  Shift,
  AuditEntry,
  SyncCollectionName,
  SyncTombstone,
} from '../types';
import {
  ensureSyncMeta,
  mergeTombstones,
  sameContent,
  stampRecords,
  EPOCH_ISO,
  type SyncRecord,
} from './syncMerge';
import {
  defaultLicense,
  defaultSettings,
  initialEntities,
  initialMedicines,
  initialTransactions,
  initialSales,
  initialExpenses,
} from './seedData';
import { CryptoService } from './cryptoService';
import { idbGetAll, idbQueueSet, idbFlush, idbHealthy, idbSupported, requestPersistentStorage, storageEstimate } from './idbStore';
import { normalizeMedicines } from './inventoryService';
import { stripSettingsSecrets, hasSettingsSecrets } from './coreService';

// Re-export seed data for components that import them
export {
  defaultLicense,
  defaultSettings,
  initialEntities,
  initialMedicines,
  initialTransactions,
  initialSales,
  initialExpenses,
};

const STORAGE_KEYS = {
  ENTITIES: 'pharma_entities_v1',
  MEDICINES: 'pharma_medicines_v1',
  SALES: 'pharma_sales_v1',
  TRANSACTIONS: 'pharma_transactions_v1',
  EXPENSES: 'pharma_expenses_v1',
  SETTINGS: 'pharma_settings_v1',
  CURRENT_ROLE: 'pharma_current_role_v1',
  SESSION_USER: 'pharma_session_user_v1',
  SESSION_TIMESTAMP: 'pharma_session_ts_v1',
  PURCHASES: 'pharma_purchases_v1',
  MOVEMENTS: 'pharma_movements_v1',
  SHIFTS: 'pharma_shifts_v1',
  AUDIT: 'pharma_audit_v1',
  SYNC_TOMBSTONES: 'pharma_sync_tombstones_v1',
  SCHEMA: 'pharma_schema_v1',
  LAST_BACKUP: 'pharma_last_backup_v1',
};

/** إصدار بنية البيانات. ارفعه عند أي تغيير في شكل البيانات وأضف خطوة ترحيل في migrateData */
export const CURRENT_SCHEMA_VERSION = 3;

/** مفاتيح بيانات الصيدلية: تُحفظ في IndexedDB. بقية المفاتيح الصغيرة تبقى في localStorage. */
const DATA_KEY_RE = /^pharma_(entities|medicines|sales|transactions|expenses|settings|purchases|movements|shifts|audit|schema|sync_tombstones)_v\d+(_inst_.+)?$/;
let usingIdb = false;

// Memory cache for synchronous UI performance
const inMemoryStorage: Record<string, string> = {};

/**
 * ملاحظة أمنية: بيانات الصيدلية تُحفظ في localStorage كنص JSON عادي.
 * التشفير داخل المتصفح بمفتاح موجود في الكود لا يحمي شيئاً، لذلك أُزيل (وكان سبب فقدان البيانات).
 * الحماية الحقيقية: قفل الجهاز، النسخ الاحتياطي المشفّر بكلمة مرور، والمزامنة مع Supabase المحمي بـ RLS.
 */
const LEGACY_B64_PREFIX = 'ENC_v1:B64:';
const LEGACY_PREFIX = 'ENC_v1:';

function decodeStorageValue(stored: string): string {
  if (!stored) return '';
  if (stored.startsWith(LEGACY_B64_PREFIX)) {
    try {
      return decodeURIComponent(escape(atob(stored.substring(LEGACY_B64_PREFIX.length))));
    } catch {
      return '';
    }
  }
  if (stored.startsWith(LEGACY_PREFIX)) {
    // صيغة AES القديمة: تُحوَّل مرة واحدة عند بدء التشغيل عبر migrateLegacyStorage()
    return '';
  }
  return stored;
}

function reportStorageError(e: unknown): void {
  console.warn('localStorage write failed:', e);
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('pharma:storage-error'));
    }
  } catch {}
}

function safeGetItem(key: string): string | null {
  if (inMemoryStorage[key] !== undefined) {
    return inMemoryStorage[key];
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(key);
      if (!raw) return null;
      const decoded = decodeStorageValue(raw);
      if (decoded) {
        inMemoryStorage[key] = decoded;
        return decoded;
      }
      return null; // قيمة غير قابلة للقراءة: لا نُرجع نصاً مشفّراً كأنه بيانات
    }
  } catch (e) {
    console.warn('localStorage getItem failed (private mode/restricted):', e);
  }
  return null;
}

function safeSetItem(key: string, value: string): void {
  inMemoryStorage[key] = value;
  if (usingIdb && DATA_KEY_RE.test(key)) {
    idbQueueSet(key, value);
    return;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch (e) {
    reportStorageError(e);
  }
}

/**
 * ترحيل البيانات المحفوظة بالصيغ القديمة (Base64 و AES) إلى الصيغة الحالية.
 * يُستدعى مرة واحدة قبل تشغيل الواجهة. يحافظ على بيانات المستخدمين الحاليين.
 */
/**
 * تهيئة التخزين عند التشغيل:
 * 1) ترحيل الصيغ القديمة (Base64/AES) 2) فتح IndexedDB وتحميل البيانات للذاكرة
 * 3) نقل بيانات localStorage القديمة إلى IndexedDB (مع التحقق قبل الحذف)
 * 4) ترحيل بنية البيانات (التشغيلات...)
 */
export async function initStorage(): Promise<{ engine: 'indexeddb' | 'localstorage'; migrated: number }> {
  const legacy = await migrateLegacyStorage();
  let moved = 0;
  if (typeof window !== 'undefined' && idbSupported()) {
    const all = await idbGetAll();
    if (all) {
      usingIdb = true;
      for (const [k, v] of Object.entries(all)) inMemoryStorage[k] = v;

      // نقل المفاتيح الموجودة في localStorage ولم تُنقل بعد
      try {
        const lsKeys: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (k && DATA_KEY_RE.test(k)) lsKeys.push(k);
        }
        const toRemove: string[] = [];
        const isEmptyValue = (v: string | undefined) => v === undefined || v === '' || v === '[]' || v === 'null';
        for (const k of lsKeys) {
          const raw = window.localStorage.getItem(k);
          if (raw === null) continue;
          const decoded = decodeStorageValue(raw);
          if (!decoded) continue;
          const inIdb = all[k];
          if (inIdb === decoded) {
            toRemove.push(k); // نفس البيانات في المكانين: نحذف نسخة localStorage بعد التحقق
          } else if (isEmptyValue(inIdb) && !isEmptyValue(decoded)) {
            // IndexedDB فارغ وlocalStorage فيه بيانات حقيقية: ننقلها
            inMemoryStorage[k] = decoded;
            idbQueueSet(k, decoded);
            moved++;
            toRemove.push(k);
          } else if (isEmptyValue(decoded)) {
            toRemove.push(k);
          }
          // خلاف ذلك (بيانات مختلفة في المكانين): نُبقي نسخة localStorage كما هي كنسخة احتياطية ولا نحذفها
        }
        await idbFlush();
        if (idbHealthy()) {
          const verify = (await idbGetAll()) || {};
          for (const k of toRemove) {
            if (verify[k] !== undefined) window.localStorage.removeItem(k);
          }
        }
      } catch (e) {
        console.warn('Move to IndexedDB failed (data stays in localStorage):', e);
      }
      void requestPersistentStorage();
    }
  }
  const migrated = await migrateData();
  return { engine: usingIdb ? 'indexeddb' : 'localstorage', migrated: legacy + moved + migrated };
}

/** ترحيل بنية البيانات بين الإصدارات (يحدث مرة واحدة لكل صيدلية) */
async function migrateData(): Promise<number> {
  let changed = 0;
  const suffixes = new Set<string>();
  const collect = (key: string) => {
    const m = key.match(/^pharma_(?:entities|medicines|sales|transactions|expenses|settings|purchases|movements|shifts|audit|schema)_v1(_inst_.+)?$/);
    if (m) suffixes.add(m[1] || '');
  };
  for (const k of Object.keys(inMemoryStorage)) collect(k);
  try {
    if (typeof window !== 'undefined') {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k) collect(k);
      }
    }
  } catch {}
  const listBases = [
    'entities', 'medicines', 'sales', 'transactions', 'expenses',
    'purchases', 'movements', 'shifts', 'audit',
  ];
  for (const suffix of suffixes) {
    const schemaKey = `pharma_schema_v1${suffix}`;
    const current = parseInt(safeGetItem(schemaKey) || '1', 10) || 1;
    if (current >= CURRENT_SCHEMA_VERSION) continue;
    for (const base of listBases) {
      const key = `pharma_${base}_v1${suffix}`;
      const raw = safeGetItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) continue;
        // إصدار 2: تشغيلات الأدوية. إصدار 3: ختم updatedAt/version
        // لكل سجل قديم (من تاريخه الأصلي إن وجد) لدمج متعدد الأجهزة
        // آمن، دون حذف أو تغيير أي محتوى.
        const normalized = base === 'medicines' ? normalizeMedicines(parsed) : parsed;
        safeSetItem(key, JSON.stringify(ensureSyncMeta(normalized)));
        changed += parsed.length;
      } catch {}
    }
    const settingsKey = `pharma_settings_v1${suffix}`;
    const rawSettings = safeGetItem(settingsKey);
    if (rawSettings) {
      try {
        const parsed = JSON.parse(rawSettings);
        if (parsed && typeof parsed === 'object') {
          safeSetItem(settingsKey, JSON.stringify({
            ...defaultSettings,
            ...parsed,
            license: { ...defaultLicense, ...(parsed.license || {}) },
            updatedAt: parsed.updatedAt || EPOCH_ISO,
            version: typeof parsed.version === 'number' ? parsed.version : 1,
          }));
        }
      } catch {}
    }
    safeSetItem(schemaKey, String(CURRENT_SCHEMA_VERSION));
  }
  await idbFlush();
  return changed;
}

/** ينتظر انتهاء كل عمليات الحفظ المعلّقة (استدعِه قبل إعادة تحميل الصفحة) */
export async function flushStorage(): Promise<void> {
  await idbFlush();
}

export async function getStorageInfo(): Promise<{
  engine: 'indexeddb' | 'localstorage';
  usageBytes: number;
  quotaBytes: number;
}> {
  const est = await storageEstimate();
  return { engine: usingIdb ? 'indexeddb' : 'localstorage', usageBytes: est?.usage || 0, quotaBytes: est?.quota || 0 };
}

/** لقطة خام لكل بيانات البرنامج (للنسخة الاحتياطية الطارئة) */
export function exportRawDump(): Record<string, string> {
  const dump: Record<string, string> = {};
  for (const [k, v] of Object.entries(inMemoryStorage)) if (k.startsWith('pharma_')) dump[k] = v;
  try {
    if (typeof window !== 'undefined') {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith('pharma_') && dump[k] === undefined) dump[k] = window.localStorage.getItem(k) || '';
      }
    }
  } catch {}
  return dump;
}

export async function migrateLegacyStorage(): Promise<number> {
  let migrated = 0;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 0;
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith('pharma_')) keys.push(k);
    }
    for (const k of keys) {
      const raw = window.localStorage.getItem(k);
      if (!raw || !raw.startsWith(LEGACY_PREFIX)) continue;
      let plain = '';
      if (raw.startsWith(LEGACY_B64_PREFIX)) {
        plain = decodeStorageValue(raw);
      } else {
        plain = await CryptoService.decryptLegacyData(raw);
      }
      if (plain && !plain.startsWith(LEGACY_PREFIX)) {
        window.localStorage.setItem(k, plain);
        migrated++;
      }
    }
  } catch (e) {
    console.warn('Legacy storage migration failed:', e);
  }
  return migrated;
}

function getInstanceKey(baseKey: string, specificInstanceId?: string): string {
  const instanceId = specificInstanceId || safeGetItem('pharma_active_instance_id_v1') || 'default';
  if (instanceId === 'default') {
    return baseKey;
  }
  return `${baseKey}_inst_${instanceId}`;
}

export class AppStorage {
  /**
   * إدارة أدوار المستخدمين والجلسات
   */
  // الدور يُحفظ في الذاكرة فقط (وليس في localStorage) حتى لا يمكن رفع الصلاحية بتعديل المتصفح.
  // عند إعادة فتح البرنامج يبدأ بأقل صلاحية (صيدلي) ويتطلب الـ PIN للارتقاء.
  private static currentRole: UserRole = 'pharmacist';

  static getCurrentRole(): UserRole {
    return this.currentRole;
  }

  static setCurrentRole(role: UserRole): void {
    this.currentRole = role;
    this.updateLastActivity();
  }

  static getSessionUser(): string | null {
    return safeGetItem(STORAGE_KEYS.SESSION_USER);
  }

  static setSessionUser(username: string): void {
    safeSetItem(STORAGE_KEYS.SESSION_USER, username);
    this.updateLastActivity();
  }

  static updateLastActivity(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(STORAGE_KEYS.SESSION_TIMESTAMP, Date.now().toString());
      }
    } catch {}
  }

  static isSessionExpired(timeoutMinutes: number = 20): boolean {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const lastTs = window.localStorage.getItem(STORAGE_KEYS.SESSION_TIMESTAMP);
        if (!lastTs) return false;
        const diffMinutes = (Date.now() - parseInt(lastTs, 10)) / (1000 * 60);
        return diffMinutes > timeoutMinutes;
      }
    } catch {}
    return false;
  }

  static invalidateSession(): void {
    this.currentRole = 'pharmacist';
    try {
      if (typeof window !== 'undefined') {
        if (window.localStorage) {
          window.localStorage.removeItem(STORAGE_KEYS.SESSION_USER);
          window.localStorage.removeItem(STORAGE_KEYS.SESSION_TIMESTAMP);
        }
        if (window.sessionStorage) {
          window.sessionStorage.clear();
        }
      }
    } catch {}
  }

  static getActiveInstanceId(): string {
    return safeGetItem('pharma_active_instance_id_v1') || 'default';
  }

  static setActiveInstanceId(id: string): void {
    safeSetItem('pharma_active_instance_id_v1', id);
  }

  /**
   * الكيانات والحسابات (مشفرة في التخزين)
   */
  static getEntities(instanceId?: string): Entity[] {
    const key = getInstanceKey(STORAGE_KEYS.ENTITIES, instanceId);
    const data = safeGetItem(key);
    const active = instanceId || this.getActiveInstanceId();
    if (!data) {
      return [];
    }
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  static saveEntities(entities: Entity[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    this.saveList('entities', STORAGE_KEYS.ENTITIES, entities, instanceId, opts);
  }

  /**
   * الأدوية والمخزون (مشفرة في التخزين)
   */
  static getMedicines(instanceId?: string): Medicine[] {
    const key = getInstanceKey(STORAGE_KEYS.MEDICINES, instanceId);
    const data = safeGetItem(key);
    const active = instanceId || this.getActiveInstanceId();
    if (!data) {
      return [];
    }
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? normalizeMedicines(parsed) : [];
    } catch {
      return [];
    }
  }

  static saveMedicines(medicines: Medicine[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    this.saveList('medicines', STORAGE_KEYS.MEDICINES, medicines, instanceId, opts);
  }

  /**
   * فواتير المبيعات (مشفرة في التخزين)
   */
  static getSales(instanceId?: string): SaleInvoice[] {
    const key = getInstanceKey(STORAGE_KEYS.SALES, instanceId);
    const data = safeGetItem(key);
    const active = instanceId || this.getActiveInstanceId();
    if (!data) {
      return [];
    }
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  static saveSales(sales: SaleInvoice[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    this.saveList('sales', STORAGE_KEYS.SALES, sales, instanceId, opts);
  }

  /**
   * الحركات المالية وكشوف الحسابات (مشفرة في التخزين)
   */
  static getTransactions(instanceId?: string): FinancialTransaction[] {
    const key = getInstanceKey(STORAGE_KEYS.TRANSACTIONS, instanceId);
    const data = safeGetItem(key);
    const active = instanceId || this.getActiveInstanceId();
    if (!data) {
      return [];
    }
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  static saveTransactions(transactions: FinancialTransaction[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    this.saveList('transactions', STORAGE_KEYS.TRANSACTIONS, transactions, instanceId, opts);
  }

  /**
   * المصاريف وسندات الصرف (مشفرة في التخزين)
   */
  static getExpenses(instanceId?: string): Expense[] {
    const key = getInstanceKey(STORAGE_KEYS.EXPENSES, instanceId);
    const data = safeGetItem(key);
    const active = instanceId || this.getActiveInstanceId();
    if (!data) {
      return [];
    }
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  static saveExpenses(expenses: Expense[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    this.saveList('expenses', STORAGE_KEYS.EXPENSES, expenses, instanceId, opts);
  }

  /**
   * إعدادات الصيدلية والحماية
   */
  /* ---------- المجموعات الجديدة: مشتريات، حركات مخزون، ورديات، تدقيق ---------- */

  /* ---------- المزامنة: ختم تلقائي وشواهد حذف ---------- */

  /** شواهد حذف السجلات لهذه الصيدلية (تُزامَن حتى لا تعود المحذوفات من جهاز آخر) */
  static getTombstones(instanceId?: string): SyncTombstone[] {
    return this.readList<SyncTombstone>(STORAGE_KEYS.SYNC_TOMBSTONES, instanceId);
  }

  static saveTombstones(list: SyncTombstone[], instanceId?: string): void {
    // حد أعلى واسع: الشاهد الصغير أرخص بكثير من عودة سجل محذوف
    const capped = list.length > 20000 ? list.slice(list.length - 20000) : list;
    safeSetItem(getInstanceKey(STORAGE_KEYS.SYNC_TOMBSTONES, instanceId), JSON.stringify(capped));
  }

  /**
   * حفظ قائمة مع ختم المزامنة: السجل الجديد أو المعدَّل يُختم الآن
   * (updatedAt + version أعلى)، وغير المعدَّل يحتفظ بختمه حتى لا يبدو
   * أحدث من تعديل حقيقي على جهاز آخر. الحذف العادي (من الواجهة) يترك
   * شاهد حذف؛ الاستبدال الكامل (استعادة/مسح/تجريبي/تطبيق مزامنة)
   * يمرر trackDeletions:false حتى لا يمحو بيانات الأجهزة الأخرى.
   * حركات المخزون والتدقيق سجلان للإضافة فقط فلا تُتتبع حذوفاتهما
   * (تقليص القائمة عند الحد الأقصى ليس حذفاً مقصوداً).
   * preserveStamps: تطبيق نتيجة مزامنة/دمج واردة. السجل الوارد يحتفظ
   * بطابعه/إصداره الأصليين حرفياً ولو اختلف محتواه عن المحفوظ، فلا
   * تُعاد ختم نسخة أقدم كأنها تعديل الآن فتتغلب على تعديل جهاز ثالث.
   * الختم الجديد للتعديلات المحلية الحقيقية فقط (المسار الافتراضي).
   */
  private static saveList<T extends SyncRecord>(
    collection: SyncCollectionName,
    baseKey: string,
    list: T[],
    instanceId?: string,
    opts?: { trackDeletions?: boolean; preserveStamps?: boolean }
  ): void {
    const target = instanceId || this.getActiveInstanceId();
    const key = getInstanceKey(baseKey, target);
    let previous: T[] = [];
    try {
      const rawPrev = safeGetItem(key);
      const parsed = rawPrev ? JSON.parse(rawPrev) : [];
      if (Array.isArray(parsed)) previous = parsed;
    } catch {}
    const prevById = new Map(previous.filter(r => r && typeof r.id === 'string').map(r => [r.id, r]));
    const now = new Date().toISOString();
    const stamped = (list || []).map(record => {
      if (!record || typeof record.id !== 'string') return record;
      if (opts?.preserveStamps) {
        // وارد من مزامنة: الطابع الأصلي يبقى. الناقص فقط يُستنتج من
        // تاريخ السجل (لا «الآن») حتى لا يبدو أحدث مما هو.
        if (record.updatedAt && typeof record.version === 'number') return record;
        return ensureSyncMeta([record])[0];
      }
      const prev = prevById.get(record.id);
      if (!prev) {
        // سجل وارد من مزامنة/نسخة احتياطية يحمل ختمه: نحتفظ به
        return record.updatedAt
          ? { ...record, version: typeof record.version === 'number' ? record.version : 1 }
          : { ...record, updatedAt: now, version: 1 };
      }
      if (sameContent(prev, record)) {
        // بلا تغيير: الختم الأحدث بين المحفوظ والوارد (استعادة نسخة مثلاً)
        const keepIncoming = (record.updatedAt || '') > (prev.updatedAt || '');
        return {
          ...record,
          updatedAt: keepIncoming ? record.updatedAt : prev.updatedAt || record.updatedAt || now,
          version: keepIncoming ? record.version || prev.version || 1 : prev.version || record.version || 1,
        };
      }
      return { ...record, updatedAt: now, version: (prev.version || record.version || 1) + 1 };
    });
    safeSetItem(key, JSON.stringify(stamped));

    const appendOnly = collection === 'movements' || collection === 'audit';
    if (appendOnly) return;
    const nextIds = new Set(stamped.filter(r => r && typeof r.id === 'string').map(r => r.id));
    let tombstones = this.getTombstones(target);
    const before = JSON.stringify(tombstones);
    if (opts?.trackDeletions !== false) {
      const removed = previous.filter(r => r && typeof r.id === 'string' && !nextIds.has(r.id));
      if (removed.length) {
        tombstones = mergeTombstones(tombstones, removed.map(r => ({
          collection,
          recordId: r.id,
          deletedAt: now,
          version: (r.version || 1) + 1,
        })));
      }
    }
    // سجل عاد للظهور بختم أحدث من شاهد حذفه (استعادة/تعديل بعد حذف): الشاهد انتهى
    tombstones = tombstones.filter(t => {
      if (t.collection !== collection || !nextIds.has(t.recordId)) return true;
      const rec = stamped.find(r => r && r.id === t.recordId);
      return !rec || (rec.updatedAt || '') <= t.deletedAt;
    });
    if (JSON.stringify(tombstones) !== before) this.saveTombstones(tombstones, target);
  }

  private static readList<T>(base: string, instanceId?: string): T[] {
    const data = safeGetItem(getInstanceKey(base, instanceId));
    if (!data) return [];
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }

  static getPurchases(instanceId?: string): PurchaseInvoice[] {
    return this.readList<PurchaseInvoice>(STORAGE_KEYS.PURCHASES, instanceId);
  }
  static savePurchases(list: PurchaseInvoice[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    this.saveList('purchases', STORAGE_KEYS.PURCHASES, list, instanceId, opts);
  }

  static getMovements(instanceId?: string): StockMovement[] {
    return this.readList<StockMovement>(STORAGE_KEYS.MOVEMENTS, instanceId);
  }
  static saveMovements(list: StockMovement[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    // نحتفظ بآخر 30,000 حركة فقط حتى لا يتضخم التخزين
    const capped = list.length > 30000 ? list.slice(list.length - 30000) : list;
    this.saveList('movements', STORAGE_KEYS.MOVEMENTS, capped, instanceId, opts);
  }

  static getShifts(instanceId?: string): Shift[] {
    return this.readList<Shift>(STORAGE_KEYS.SHIFTS, instanceId);
  }
  static saveShifts(list: Shift[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    this.saveList('shifts', STORAGE_KEYS.SHIFTS, list, instanceId, opts);
  }

  static getAudit(instanceId?: string): AuditEntry[] {
    return this.readList<AuditEntry>(STORAGE_KEYS.AUDIT, instanceId);
  }
  static saveAudit(list: AuditEntry[], instanceId?: string, opts?: { trackDeletions?: boolean; preserveStamps?: boolean }): void {
    const capped = list.length > 3000 ? list.slice(list.length - 3000) : list;
    this.saveList('audit', STORAGE_KEYS.AUDIT, capped, instanceId, opts);
  }

  /** تاريخ آخر نسخة احتياطية (لتذكير المستخدم) */
  static getLastBackupAt(): string | null {
    try {
      return typeof window !== 'undefined' ? window.localStorage.getItem(STORAGE_KEYS.LAST_BACKUP) : null;
    } catch {
      return null;
    }
  }
  static markBackupDone(): void {
    try {
      if (typeof window !== 'undefined') window.localStorage.setItem(STORAGE_KEYS.LAST_BACKUP, new Date().toISOString());
    } catch {}
  }

  static getSettings(instanceId?: string): AppSettings {
    const key = getInstanceKey(STORAGE_KEYS.SETTINGS, instanceId);
    const data = safeGetItem(key);
    if (!data) {
      this.saveSettings(defaultSettings, instanceId);
      return defaultSettings;
    }
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') {
        return {
          ...defaultSettings,
          ...parsed,
          license: { ...defaultLicense, ...(parsed.license || {}) },
        };
      }
      return defaultSettings;
    } catch {
      return defaultSettings;
    }
  }

  static saveSettings(settings: AppSettings, instanceId?: string, opts?: { preserveStamps?: boolean }): void {
    const key = getInstanceKey(STORAGE_KEYS.SETTINGS, instanceId);
    let previous: AppSettings | null = null;
    try {
      const rawPrev = safeGetItem(key);
      if (rawPrev) previous = JSON.parse(rawPrev);
    } catch {}
    let toSave = settings;
    if (opts?.preserveStamps) {
      // إعدادات واردة من مزامنة: طابعها الأصلي يبقى ولا تُختم الآن
      toSave = settings.updatedAt
        ? settings
        : { ...settings, updatedAt: previous?.updatedAt || EPOCH_ISO, version: settings.version || previous?.version || 1 };
    } else if (previous && sameContent(
      { id: 'main_config', ...(previous as unknown as Record<string, unknown>) } as SyncRecord,
      { id: 'main_config', ...(settings as unknown as Record<string, unknown>) } as SyncRecord
    )) {
      // بلا تغيير حقيقي: احتفظ بالختم حتى لا تتغلب إعدادات قديمة على جهاز آخر
      const keepIncoming = (settings.updatedAt || '') > (previous.updatedAt || '');
      toSave = {
        ...settings,
        updatedAt: keepIncoming ? settings.updatedAt : previous.updatedAt || settings.updatedAt,
        version: keepIncoming ? settings.version || previous.version || 1 : previous.version || settings.version || 1,
      };
    } else if (previous) {
      toSave = { ...settings, updatedAt: new Date().toISOString(), version: (previous.version || settings.version || 1) + 1 };
    } else if (!settings.updatedAt) {
      toSave = { ...settings, updatedAt: new Date().toISOString(), version: settings.version || 1 };
    }
    safeSetItem(key, JSON.stringify(toSave));
  }

  static initInstanceData(
    instanceId: string,
    customSettings: AppSettings,
    seedMedicines: boolean = false
  ): void {
    this.saveSettings(customSettings, instanceId);
    this.saveEntities([], instanceId, { trackDeletions: false });
    this.saveSales([], instanceId, { trackDeletions: false });
    this.saveTransactions([], instanceId, { trackDeletions: false });
    this.saveExpenses([], instanceId, { trackDeletions: false });
    if (seedMedicines) {
      this.saveMedicines(initialMedicines, instanceId, { trackDeletions: false });
    } else {
      this.saveMedicines([], instanceId, { trackDeletions: false });
    }
  }

  static getInstanceStats(instanceId: string): {
    medicinesCount: number;
    salesCount: number;
    entitiesCount: number;
    transactionsCount: number;
  } {
    const med = this.getMedicines(instanceId);
    const sal = this.getSales(instanceId);
    const ent = this.getEntities(instanceId);
    const trx = this.getTransactions(instanceId);
    return {
      medicinesCount: med.length,
      salesCount: sal.length,
      entitiesCount: ent.length,
      transactionsCount: trx.length,
    };
  }

  // Backup & Restore
  /** تصدير عادي بلا أسرار/تجزئات؛ الأسرار فقط داخل النسخة المشفرة بكلمة مرور */
  static exportFullBackup(instanceId?: string, includeSecrets = false): string {
    const active = instanceId || this.getActiveInstanceId();
    const backup = {
      instanceId: active,
      entities: this.getEntities(active),
      medicines: this.getMedicines(active),
      sales: this.getSales(active),
      transactions: this.getTransactions(active),
      expenses: this.getExpenses(active),
      purchases: this.getPurchases(active),
      // بيانات خدمات الصيدلية/المرضى تدخل النسخة (المشفّرة) العامة.
      // إن كانت تالفة محلياً يُضمَّن أصلها الخام للاسترداد بدل بيانات فارغة تمسحها عند الاستعادة.
      ...(loadCareDataResult(active).status === 'corrupt'
        ? { pharmacyCareRawCorrupt: (() => { try { return window.localStorage.getItem(active === 'default' ? 'pharma_care_v1' : `pharma_care_v1_inst_${active}`); } catch { return null; } })() }
        : { pharmacyCare: loadCareDataResult(active).data }),
      movements: this.getMovements(active),
      shifts: this.getShifts(active),
      audit: this.getAudit(active),
      tombstones: this.getTombstones(active),
      settings: includeSecrets ? this.getSettings(active) : stripSettingsSecrets(this.getSettings(active)),
      exportedAt: new Date().toISOString(),
      version: '4.0',
    };
    return JSON.stringify(backup, null, 2);
  }

  static async exportEncryptedBackup(password?: string, instanceId?: string): Promise<string> {
    const raw = this.exportFullBackup(instanceId, true);
    return await CryptoService.exportEncryptedBackup(raw, password);
  }

  static importFullBackup(jsonString: string, targetInstanceId?: string): boolean {
    try {
      const data = JSON.parse(jsonString);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
      const target = targetInstanceId || this.getActiveInstanceId();
      const arr = (v: unknown): any[] | null => (Array.isArray(v) ? v : null);

      // تحقق من أن كل مجموعة مصفوفة قبل حفظ أي شيء، حتى لا يُفسد ملف تالف البيانات الحالية
      const entities = arr(data.entities);
      const medicines = arr(data.medicines);
      const sales = arr(data.sales);
      const transactions = arr(data.transactions);
      const expenses = arr(data.expenses);
      const purchases = arr(data.purchases);
      const movements = arr(data.movements);
      const shifts = arr(data.shifts);
      const audit = arr(data.audit);
      if (!entities && !medicines && !sales && !transactions && !expenses) return false;
      if (medicines && medicines.some(m => !m || typeof m.id !== 'string' || typeof m.tradeName !== 'string')) return false;
      if (sales && sales.some(x => !x || typeof x.invoiceNumber !== 'string' || !Array.isArray(x.items))) return false;

      // الاستعادة قرار صريح بأن هذه النسخة هي الأحدث: تُختم كل السجلات
      // الآن حتى تفوز عند المزامنة، لكن غياب سجل من النسخة لا يحذفه
      // من الأجهزة الأخرى (لا شواهد حذف من الاستعادة).
      const now = new Date().toISOString();
      const noTrack = { trackDeletions: false, preserveStamps: true };
      if (entities) this.saveEntities(stampRecords(entities, now), target, noTrack);
      if (medicines) this.saveMedicines(stampRecords(normalizeMedicines(medicines), now), target, noTrack);
      if (sales) this.saveSales(stampRecords(sales, now), target, noTrack);
      if (transactions) this.saveTransactions(stampRecords(transactions, now), target, noTrack);
      if (expenses) this.saveExpenses(stampRecords(expenses, now), target, noTrack);
      if (purchases) this.savePurchases(stampRecords(purchases, now), target, noTrack);
      if (movements) this.saveMovements(stampRecords(movements, now), target, noTrack);
      if (shifts) this.saveShifts(stampRecords(shifts, now), target, noTrack);
      if (audit) this.saveAudit(stampRecords(audit, now), target, noTrack);
      const tombstones = arr(data.tombstones);
      if (tombstones) this.saveTombstones(tombstones, target);
      // بيانات الخدمات: تُتحقق كاملة قبل الحفظ؛ نسخة قديمة بلا pharmacyCare
      // تترك بيانات الخدمات الحالية كما هي (لا مسح).
      let careData: ReturnType<typeof validateCareData>['data'];
      if ('pharmacyCare' in data) {
        const v = validateCareData(data.pharmacyCare);
        if (!v.ok) return false;
        careData = v.data;
      }
      if (careData && !saveCareData(careData, target).ok) return false;
      if (data.settings && typeof data.settings === 'object') {
        // نسخة عادية بلا أسرار: نحتفظ بأسرار الجهاز الحالي حتى لا يُقفل على صاحبه
        const incoming = data.settings as AppSettings;
        const mergedSettings = hasSettingsSecrets(incoming)
          ? incoming
          : { ...incoming, ...Object.fromEntries(Object.entries(this.getSettings(target)).filter(([k]) => /pin|password|salt/i.test(k))) };
        this.saveSettings({ ...mergedSettings, updatedAt: now, version: ((mergedSettings as AppSettings).version || 1) + 1 }, target, { preserveStamps: true });
      }
      return true;
    } catch (e) {
      console.error('Backup restore error:', e);
      return false;
    }
  }

  static async importEncryptedBackup(content: string, password?: string, targetInstanceId?: string): Promise<boolean> {
    try {
      const decrypted = await CryptoService.importEncryptedBackup(content, password);
      if (!decrypted) return false;
      return this.importFullBackup(decrypted, targetInstanceId);
    } catch (err) {
      console.error('Import encrypted backup failed:', err);
      throw err;
    }
  }

  /** مسح بيانات الصيدلية (فارغة تماماً). لا يُعاد تحميل أي بيانات تجريبية. */
  static resetToDefault(instanceId?: string): void {
    const target = instanceId || this.getActiveInstanceId();
    this.saveEntities([], target, { trackDeletions: false });
    this.saveMedicines([], target, { trackDeletions: false });
    this.saveSales([], target, { trackDeletions: false });
    this.saveTransactions([], target, { trackDeletions: false });
    this.saveExpenses([], target, { trackDeletions: false });
    this.savePurchases([], target, { trackDeletions: false });
    this.saveMovements([], target, { trackDeletions: false });
    this.saveShifts([], target, { trackDeletions: false });
    this.saveAudit([], target, { trackDeletions: false });
    clearCareData(target); // مسح فعلي لبيانات المرضى/الخدمات ونسخها المحلية
    if (target === 'default') this.saveSettings(defaultSettings, 'default');
  }

  /** تحميل بيانات تجريبية للتعلم والتجربة (يستبدل البيانات الحالية، فاستخدمه بعد أخذ نسخة احتياطية) */
  static loadDemoData(instanceId?: string): void {
    const target = instanceId || this.getActiveInstanceId();
    this.saveEntities(initialEntities, target, { trackDeletions: false });
    this.saveMedicines(normalizeMedicines(initialMedicines), target, { trackDeletions: false });
    this.saveSales(initialSales, target, { trackDeletions: false });
    this.saveTransactions(initialTransactions, target, { trackDeletions: false });
    this.saveExpenses(initialExpenses, target, { trackDeletions: false });
    this.savePurchases([], target, { trackDeletions: false });
    this.saveMovements([], target, { trackDeletions: false });
    this.saveShifts([], target, { trackDeletions: false });
    this.saveAudit([], target, { trackDeletions: false });
    clearCareData(target); // بيانات تجريبية لا تختلط بملفات مرضى حقيقية
  }
}
