import React, { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import {
  Entity,
  Medicine,
  SaleInvoice,
  FinancialTransaction,
  Expense,
  AppSettings,
  UserRole,
  TransactionType,
  PurchaseInvoice,
  StockMovement,
  Shift,
} from './types';
import { AppStorage, defaultSettings } from './services/storage';
import { ThemeService, ThemeId } from './services/themeService';
import {
  SupabaseService,
  needsSwitchConfirmation,
  validateSupabaseConfig,
} from './services/supabaseService';
import {
  mergeRecords,
  mergeSettings,
  mergeTombstones,
  mergeWithTombstones,
  reconcileEntityBalances,
  reconcileMedicineStock,
  sanitizeSettingsForSync,
} from './services/syncMerge';
import { Header } from './components/Header';
import { Sidebar, NavTab } from './components/Sidebar';
import { MobileNav } from './components/MobileNav';
import { SplashScreen } from './components/SplashScreen';
import { SecurityLockModal } from './components/SecurityLockModal';
import { DashboardView } from './views/DashboardView';
import { EntitiesView } from './views/EntitiesView';
import { POSView } from './views/POSView';
import { InventoryView } from './views/InventoryView';
import { ExpensesView } from './views/ExpensesView';
import { InstanceLoginModal } from './components/InstanceLoginModal';
import { FirstTimeSetupModal } from './components/FirstTimeSetupModal';
import { InstanceService } from './services/instanceService';
import { uid, round2, localDateString, localDateTimeString, isFiniteNonNegative } from './services/saleService';
import {
  applyCustomerReturn,
  applySaleToMedicines,
  makeMovement,
  normalizeMedicine,
  normalizeMedicines,
  removeFromBatch,
  removeLooseUnits,
  setBatchQuantity,
  setLooseQuantity,
  validateStocktakeCounts,
  packSizeOf,
  expiringBatches,
  CustomerReturnRequestLine,
} from './services/inventoryService';
import {
  applyPurchaseToMedicines,
  entityDeletionBlocker,
  recalculateLedger,
  returnDirectionFor,
  settleCustomerReturn,
  shiftCashBreakdown,
  validatePurchase,
  validateShiftCash,
} from './services/coreService';
import { AuditService } from './services/auditService';
import {
  cacheVerifiedLicense, evaluateLicense, evaluateOffline, getOrCreateDeviceId,
  readCachedLicense, type LicenseEvaluation,
} from './services/licenseService';
import { AlertCircle, Key, Sparkles, CheckCircle2, AlertTriangle } from 'lucide-react';

// تحميل كسول: هذه الشاشات والنوافذ لا تُحمَّل إلا عند فتحها (يقلل حجم التحميل الأول)
const AboutModal = lazy(() => import('./components/AboutModal').then(m => ({ default: m.AboutModal })));
const ThemeSelectorModal = lazy(() => import('./components/ThemeSelectorModal').then(m => ({ default: m.ThemeSelectorModal })));
const DeviceSyncModal = lazy(() => import('./components/DeviceSyncModal').then(m => ({ default: m.DeviceSyncModal })));
const SupabaseSyncModal = lazy(() => import('./components/SupabaseSyncModal').then(m => ({ default: m.SupabaseSyncModal })));
const PharmacyInstanceManagerModal = lazy(() => import('./components/PharmacyInstanceManagerModal').then(m => ({ default: m.PharmacyInstanceManagerModal })));
const ReportsView = lazy(() => import('./views/ReportsView').then(m => ({ default: m.ReportsView })));
const SettingsView = lazy(() => import('./views/SettingsView').then(m => ({ default: m.SettingsView })));
const SuperAdminView = lazy(() => import('./views/SuperAdminView').then(m => ({ default: m.SuperAdminView })));
const PurchasesView = lazy(() => import('./views/PurchasesView').then(m => ({ default: m.PurchasesView })));
const TransactionsView = lazy(() => import('./views/TransactionsView').then(m => ({ default: m.TransactionsView })));
const PharmacyCareView = lazy(() => import('./views/PharmacyCareView').then(m => ({ default: m.PharmacyCareView })));

export default function App() {
  // Toast notification state
  const [toast, setToast] = useState<{ message: string; type?: 'success' | 'info' | 'error' } | null>(null);

  const showToast = useCallback((message: string, type: 'success' | 'info' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 4000);
  }, []);

  // State from LocalStorage
  const [entities, setEntities] = useState<Entity[]>(() => AppStorage.getEntities());
  const [medicines, setMedicines] = useState<Medicine[]>(() => AppStorage.getMedicines());
  const [sales, setSales] = useState<SaleInvoice[]>(() => AppStorage.getSales());
  const [transactions, setTransactions] = useState<FinancialTransaction[]>(() =>
    AppStorage.getTransactions()
  );
  const [expenses, setExpenses] = useState<Expense[]>(() => AppStorage.getExpenses());
  const [settings, setSettings] = useState<AppSettings>(() => AppStorage.getSettings());
  const [purchases, setPurchases] = useState<PurchaseInvoice[]>(() => AppStorage.getPurchases());
  const [movements, setMovements] = useState<StockMovement[]>(() => AppStorage.getMovements());
  const [shifts, setShifts] = useState<Shift[]>(() => AppStorage.getShifts());

  // Theme State
  const [currentThemeId, setCurrentThemeId] = useState<ThemeId>(() => ThemeService.getStoredTheme());

  // UI Navigation & Modals
  const [currentTab, setCurrentTab] = useState<NavTab>('dashboard');
  const [currentRole, setCurrentRole] = useState<UserRole>(() => AppStorage.getCurrentRole());
  const [isLocked, setIsLocked] = useState<boolean>(() => {
    const st = AppStorage.getSettings();
    // isPinRequired منفّذ: عند تفعيله ووجود PIN يبدأ البرنامج مقفلاً
    return st.isPinRequired !== false && !!(st.pincodeHash || st.pincode);
  });
  const [showSplash, setShowSplash] = useState(false);
  const [showAboutModal, setShowAboutModal] = useState(false);
  const [showSupabaseModal, setShowSupabaseModal] = useState(false);
  const [showThemeModal, setShowThemeModal] = useState(false);
  const [showDeviceSyncModal, setShowDeviceSyncModal] = useState(false);
  const [showInstanceManagerModal, setShowInstanceManagerModal] = useState(false);
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState(false);
  const [selectedEntityForLedger, setSelectedEntityForLedger] = useState<Entity | null>(null);
  const [isInstanceUnlocked, setIsInstanceUnlocked] = useState<boolean>(() =>
    InstanceService.isInstanceAuthenticated(InstanceService.getActiveInstanceId())
  );

  // اشتراك خادمي متعدد الصيدليات: الخادم مرجع عند الربط، والمحلي
  // للنسخ القائمة. لا قفل مفاجئ: سماح بعد الانتهاء ودون إنترنت.
  const [serverLicenseEval, setServerLicenseEval] = useState<LicenseEvaluation | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const instanceId = InstanceService.getActiveInstanceId();
      try {
        const lic = await SupabaseService.checkServerLicense();
        if (cancelled) return;
        if (lic) {
          cacheVerifiedLicense(instanceId, lic);
          const reg = await SupabaseService.registerLicenseDevice(getOrCreateDeviceId(instanceId));
          if (!cancelled) {
            setServerLicenseEval(
              evaluateLicense(lic, { thisDeviceRegistered: reg === 'registered' || reg === 'exists' })
            );
          }
        } else {
          setServerLicenseEval(evaluateOffline(readCachedLicense(instanceId)));
        }
      } catch {
        if (!cancelled) setServerLicenseEval(evaluateOffline(readCachedLicense(instanceId)));
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Switch active pharmacy workspace instance
  const handleSwitchInstance = useCallback((newInstanceId: string) => {
    // تبديل الصيدلية أثناء مزامنة يلغيها بأمان قبل أي تلوث متبادل
    SupabaseService.notifyContextChanged();
    InstanceService.setActiveInstanceId(newInstanceId);
    setEntities(AppStorage.getEntities(newInstanceId));
    setMedicines(AppStorage.getMedicines(newInstanceId));
    setSales(AppStorage.getSales(newInstanceId));
    setTransactions(AppStorage.getTransactions(newInstanceId));
    setExpenses(AppStorage.getExpenses(newInstanceId));
    setSettings(AppStorage.getSettings(newInstanceId));
    setPurchases(AppStorage.getPurchases(newInstanceId));
    setMovements(AppStorage.getMovements(newInstanceId));
    setShifts(AppStorage.getShifts(newInstanceId));
    setIsInstanceUnlocked(InstanceService.isInstanceAuthenticated(newInstanceId));
  }, []);

  // Initialize theme on mount
  useEffect(() => {
    ThemeService.applyTheme(currentThemeId);
  }, [currentThemeId]);

  // Persist current role
  useEffect(() => {
    AppStorage.setCurrentRole(currentRole);
  }, [currentRole]);

  // Handle switching role between regular pharmacist and admin/super_admin
  const handleToggleRole = () => {
    if (currentRole === 'pharmacist') {
      setIsLocked(true); // Prompts for Admin PIN
    } else {
      // One-click drop permissions back to regular user (pharmacist) for security
      setCurrentRole('pharmacist');
      if (currentTab === 'reports' || currentTab === 'settings' || currentTab === 'super_admin' || currentTab === 'purchases') {
        setCurrentTab('dashboard');
      }
      showToast('تم تفعيل وضع المستخدم العادي (الصيدلي / الكاشير) وحجب الصلاحيات الإدارية 👤', 'info');
    }
  };

  const handleSelectTheme = (themeId: ThemeId) => {
    setCurrentThemeId(themeId);
    ThemeService.applyTheme(themeId);
  };

  // Check URL parameters for instance/pharmacy or 1-click QR Pairing from other devices
  useEffect(() => {
    (async () => {
    try {
      if (typeof window !== 'undefined' && window.location.search) {
        const params = new URLSearchParams(window.location.search);

        // 1. Check for isolated pharmacy instance code in URL (?instance=... or ?pharmacy=...)
        const instanceParam = params.get('instance') || params.get('pharmacy');
        let targetInstanceId = InstanceService.getActiveInstanceId();

        if (instanceParam) {
          const targetCode = decodeURIComponent(instanceParam).trim();
          const allInstances = InstanceService.getInstances();
          const found = allInstances.find(
            i => i.id === targetCode || i.code.toLowerCase() === targetCode.toLowerCase()
          );
          if (found) {
            targetInstanceId = found.id;
            handleSwitchInstance(found.id);
          } else {
            // Auto-register instance if opened via link
            const newInst = await InstanceService.createInstance({
              pharmacyName: targetCode.startsWith('PH-') ? `صيدلية (${targetCode})` : targetCode,
              ownerName: 'الصيدلي المسؤول',
              phone: '0590000000',
              customCode: targetCode.toUpperCase(),
              initEmpty: true,
            });
            targetInstanceId = newInst.id;
            handleSwitchInstance(newInst.id);
          }
        }

        // 2. Check for Supabase sync parameters
        const syncUrl = params.get('sync_url');
        const syncKey = params.get('sync_key');
        if (syncUrl && syncKey) {
          const currentConfig = SupabaseService.getConfig(targetInstanceId);
          const decodedUrl = decodeURIComponent(syncUrl);
          const decodedKey = decodeURIComponent(syncKey);
          // أمان: https لمشروع supabase.co ومفتاح anon فقط (service_role
          // يُرفض ولا يُحفظ)، وموافقة صريحة تسمّي المشروع، وتأكيد
          // إضافي عند تبديل مشروع/مفتاح قائم حتى لا تُدمج صيدليتان.
          const check = validateSupabaseConfig(decodedUrl, decodedKey);
          const switching = needsSwitchConfirmation(currentConfig, {
            url: decodedUrl,
            anonKey: decodedKey,
          });
          const approved =
            check.ok &&
            (!switching ||
              window.confirm(
                `يطلب هذا الرابط ربط هذه الصيدلية بمشروع Supabase مختلف (${check.projectRef}) عن الحالي.\n\nالمزامنة بعدها قد تدمج بيانات هذه الصيدلية مع بيانات ذلك المشروع. هل التبديل مقصود وتثق بمصدر الرابط؟`
              )) &&
            (currentConfig.url === decodedUrl && currentConfig.anonKey === decodedKey
              ? true
              : window.confirm(
                  `يطلب هذا الرابط ربط الجهاز بمشروع Supabase (${check.projectRef}) بمفتاح anon العام.\n\nالمفتاح العام وحده لا يفتح البيانات (يلزم تسجيل الدخول)، لكن لا تقبل روابط ربط إلا من أجهزة صيدليتك. هل تريد المتابعة؟`
                ));
          if (!approved) {
            if (!check.ok) showToast(check.error || 'رابط ربط Supabase غير صالح.', 'error');
            window.history.replaceState({}, document.title, window.location.pathname);
          } else if (currentConfig.url !== decodedUrl || currentConfig.anonKey !== decodedKey) {
            const saveError = SupabaseService.saveConfig(
              {
                url: decodedUrl,
                anonKey: decodedKey,
                isConnected: true,
                lastSyncedAt: new Date().toLocaleTimeString('ar-EG'),
              },
              targetInstanceId,
              { allowRebind: switching }
            );
            if (saveError) {
              showToast(saveError, 'error');
            } else {
              showToast('🎉 تم ربط هذا الجهاز تلقائياً بقاعدة بيانات الصيدلية السحابية (Supabase) بنجاح!', 'success');
            }
            window.history.replaceState({}, document.title, window.location.pathname);
          }
        }
      }
    } catch (e) {
      console.warn('URL query param parse failed:', e);
    }
    })();
  }, [handleSwitchInstance]);

  // Sync to localStorage whenever states change
  useEffect(() => {
    AppStorage.saveEntities(entities);
  }, [entities]);

  useEffect(() => {
    AppStorage.saveMedicines(medicines);
  }, [medicines]);

  useEffect(() => {
    AppStorage.saveSales(sales);
  }, [sales]);

  useEffect(() => {
    AppStorage.saveTransactions(transactions);
  }, [transactions]);

  useEffect(() => {
    AppStorage.saveExpenses(expenses);
  }, [expenses]);

  useEffect(() => {
    AppStorage.saveSettings(settings);
  }, [settings]);

  useEffect(() => {
    AppStorage.savePurchases(purchases);
  }, [purchases]);

  useEffect(() => {
    AppStorage.saveMovements(movements);
  }, [movements]);

  useEffect(() => {
    AppStorage.saveShifts(shifts);
  }, [shifts]);

  // تنبيه المستخدم إذا فشل الحفظ (مثلاً امتلاء مساحة المتصفح) بدل الفشل الصامت
  useEffect(() => {
    const onStorageError = () =>
      showToast('تعذّر حفظ البيانات على هذا الجهاز (المساحة ممتلئة أو التخزين محظور). صدّر نسخة احتياطية الآن.', 'error');
    window.addEventListener('pharma:storage-error', onStorageError);
    return () => window.removeEventListener('pharma:storage-error', onStorageError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Global Keyboard shortcuts (e.g. F2 for POS)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        setCurrentTab('pos');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // إدارة الجلسات: تسجيل خروج تلقائي بعد فترة خمول (15–30 دقيقة)
  useEffect(() => {
    const timeoutMinutes = settings.sessionTimeoutMinutes || 20;

    const resetActivity = () => {
      AppStorage.updateLastActivity();
    };

    const events = ['mousedown', 'keydown', 'touchstart', 'scroll'];
    events.forEach(evt => window.addEventListener(evt, resetActivity, { passive: true }));

    // فحص انتهاء مدة الجلسة كل 30 ثانية
    const interval = setInterval(() => {
      if (currentRole !== 'pharmacist' && AppStorage.isSessionExpired(timeoutMinutes)) {
        AppStorage.invalidateSession();
        setCurrentRole('pharmacist');
        setIsLocked(true);
        showToast(
          `🔒 تم قفل النظام تلقائياً بسبب الخمول لأكثر من ${timeoutMinutes} دقيقة لحماية بيانات الصيدلية.`,
          'info'
        );
      }
    }, 30000);

    return () => {
      events.forEach(evt => window.removeEventListener(evt, resetActivity));
      clearInterval(interval);
    };
  }, [currentRole, settings.sessionTimeoutMinutes, showToast]);

  // مزامنة دورية كاملة (دمج متعدد الأجهزة) كل 10 دقائق إذا كان متصلاً.
  // قفل المزامنة الواحد داخل SupabaseService يمنع تزامنها مع اليدوية،
  // والنتيجة تُطبَّق فقط إن بقيت الصيدلية نفسها نشطة.
  useEffect(() => {
    const syncInterval = setInterval(async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      const activeInstId = InstanceService.getActiveInstanceId();
      if (!SupabaseService.getConfig(activeInstId).isConnected) return;
      try {
        const res = await SupabaseService.syncNow();
        if (res.data && res.instanceId === InstanceService.getActiveInstanceId()) {
          handleApplyImportedData(res.data, res.instanceId);
        }
      } catch (err) {
        console.warn('Periodic background Supabase sync failed:', err);
      }
    }, 10 * 60 * 1000);

    return () => clearInterval(syncInterval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Notifications calculation
  const now = new Date();

  const nearExpiryCount = new Set(
    expiringBatches(medicines || [], settings.nearExpiryDays ?? 90).map(x => x.medicine.id)
  ).size;

  const lowStockCount = (medicines || []).filter(m => m && m.stockQuantity <= m.minQuantity).length;

  const currentShift = shifts.find(sh => !sh.closedAt) || null;

  // اسم المسؤول الحالي لتسجيله في الحركات وسجل التدقيق
  const actorName = (): string =>
    currentRole === 'pharmacist' || currentRole === 'accountant'
      ? 'صيدلي مناوب'
      : settings.ownerName || 'المدير';

  // Add Transaction & Update Entity Balance (مع إعادة حساب دفتر الحساب كاملاً)
  const handleAddTransaction = (
    entityId: string,
    amount: number,
    type: TransactionType,
    direction: 'debit' | 'credit',
    note: string,
    referenceNumber: string,
    opts: { customDate?: string; cashEffect?: number; shiftId?: string } = {}
  ): boolean => {
    const entity = entities.find(e => e.id === entityId);
    if (!entity) {
      showToast('الحساب غير موجود: لم تُسجَّل الحركة المالية.', 'error');
      return false;
    }
    if (!(amount > 0) || !Number.isFinite(amount)) {
      showToast('المبلغ يجب أن يكون رقماً أكبر من صفر.', 'error');
      return false;
    }
    amount = round2(amount);
    const newTx: FinancialTransaction = {
      id: uid('tx'),
      entityId,
      entityName: entity.name,
      date: opts.customDate || localDateTimeString(),
      amount,
      type,
      direction,
      balanceAfter: 0, // يُحسب في إعادة حساب الدفتر أدناه (يدعم الإدخال الرجعي)
      referenceNumber: referenceNumber || uid('REF').toUpperCase().slice(0, 14),
      note,
      recordedBy: actorName(),
      shiftId: opts.shiftId ?? currentShift?.id,
      cashEffect: opts.cashEffect,
    };
    const nextEntity: Entity = {
      ...entity,
      currentBalance: round2(entity.currentBalance + (direction === 'debit' ? amount : -amount)),
    };
    const recalculated = recalculateLedger(nextEntity, [newTx, ...transactions]);
    setTransactions(recalculated.transactions);
    setEntities(prev => prev.map(e => (e.id === entityId ? { ...nextEntity, currentBalance: recalculated.balance } : e)));
    if (selectedEntityForLedger && selectedEntityForLedger.id === entityId) {
      setSelectedEntityForLedger({ ...nextEntity, currentBalance: recalculated.balance });
    }
    return true;
  };

  // Add Entity
  const handleAddEntity = (newEntityData: Omit<Entity, 'id' | 'createdAt'>) => {
    if (!Number.isFinite(newEntityData.currentBalance) || !isFiniteNonNegative(newEntityData.creditLimit)) {
      showToast('رصيد الحساب أو حده الائتماني غير صالح.', 'error');
      return;
    }
    const newEnt: Entity = {
      ...newEntityData,
      currentBalance: round2(newEntityData.currentBalance),
      creditLimit: round2(newEntityData.creditLimit),
      id: uid('ent'),
      createdAt: localDateString(),
    };
    setEntities(prev => [newEnt, ...prev]);
    showToast(`تمت إضافة ${newEnt.name} بنجاح`, 'success');
  };

  // Update Entity
  const handleUpdateEntity = (updated: Entity) => {
    if (!Number.isFinite(updated.currentBalance) || !isFiniteNonNegative(updated.creditLimit)) {
      showToast('رصيد الحساب أو حده الائتماني غير صالح: لم يُحفظ التعديل.', 'error');
      return;
    }
    // تغيير الرصيد يدوياً يعيد حساب balanceAfter لكل الحركات حتى لا ينكسر الدفتر
    const recalculated = recalculateLedger(updated, transactions);
    const finalEntity = { ...updated, currentBalance: recalculated.balance };
    setTransactions(recalculated.transactions);
    setEntities(prev => prev.map(e => (e.id === updated.id ? finalEntity : e)));
    // Sync entityName on transactions
    setTransactions(prev =>
      prev.map(t => (t.entityId === updated.id ? { ...t, entityName: updated.name } : t))
    );
    if (selectedEntityForLedger && selectedEntityForLedger.id === updated.id) {
      setSelectedEntityForLedger(finalEntity);
    }
    showToast(`تم تحديث بيانات ${updated.name} بنجاح`, 'success');
  };

  // Delete Entity
  const handleDeleteEntity = (entityId: string) => {
    const target = entities.find(e => e.id === entityId);
    if (target) {
      const blocker = entityDeletionBlocker(target, transactions);
      if (blocker) {
        showToast(blocker, 'error');
        return;
      }
    }
    AuditService.log('حذف حساب', `${target ? target.name : entityId} (الرصيد ${target ? target.currentBalance : '-'})`, actorName());
    setEntities(prev => prev.filter(e => e.id !== entityId));
    if (selectedEntityForLedger && selectedEntityForLedger.id === entityId) {
      setSelectedEntityForLedger(null);
    }
    showToast(`تم حذف حساب ${target ? target.name : ''} بنجاح`, 'info');
  };

  // Update Transaction (مع إعادة حساب balanceAfter لكل حركات الحساب)
  const handleUpdateTransaction = (updatedTx: FinancialTransaction) => {
    const oldTx = transactions.find(t => t.id === updatedTx.id);
    if (!oldTx) return;
    if (!(updatedTx.amount > 0) || !Number.isFinite(updatedTx.amount)) {
      showToast('مبلغ الحركة يجب أن يكون رقماً أكبر من صفر.', 'error');
      return;
    }
    const entity = entities.find(e => e.id === updatedTx.entityId);
    if (!entity) {
      showToast('حساب الحركة غير موجود: لم يُحفظ التعديل.', 'error');
      return;
    }
    const oldEffect = oldTx.direction === 'debit' ? oldTx.amount : -oldTx.amount;
    const newEffect = updatedTx.direction === 'debit' ? updatedTx.amount : -updatedTx.amount;
    const nextEntity = { ...entity, currentBalance: round2(entity.currentBalance + newEffect - oldEffect) };
    const recalculated = recalculateLedger(
      nextEntity,
      transactions.map(t => (t.id === updatedTx.id ? { ...updatedTx, amount: round2(updatedTx.amount) } : t))
    );
    setTransactions(recalculated.transactions);
    setEntities(prev => prev.map(e => (e.id === entity.id ? { ...nextEntity, currentBalance: recalculated.balance } : e)));
    AuditService.log('تعديل حركة مالية', `${oldTx.referenceNumber}: ${oldTx.amount} → ${updatedTx.amount} (${oldTx.entityName})`, actorName());
    showToast('تم تحديث الحركة المالية وإعادة حساب الدفتر بنجاح', 'success');
  };

  // Delete Transaction (مع إعادة حساب balanceAfter)
  const handleDeleteTransaction = (transactionId: string) => {
    const targetTx = transactions.find(t => t.id === transactionId);
    if (!targetTx) return;
    const entity = entities.find(e => e.id === targetTx.entityId);
    const reversal = targetTx.direction === 'debit' ? -targetTx.amount : targetTx.amount;
    const remaining = transactions.filter(t => t.id !== transactionId);
    if (entity) {
      const nextEntity = { ...entity, currentBalance: round2(entity.currentBalance + reversal) };
      const recalculated = recalculateLedger(nextEntity, remaining);
      setTransactions(recalculated.transactions);
      setEntities(prev => prev.map(e => (e.id === entity.id ? { ...nextEntity, currentBalance: recalculated.balance } : e)));
    } else {
      setTransactions(remaining);
    }
    AuditService.log('حذف حركة مالية', `${targetTx.referenceNumber}: ${targetTx.amount} (${targetTx.entityName})`, actorName());
    showToast(`تم حذف الحركة ${targetTx.referenceNumber} وإعادة حساب الدفتر بنجاح`, 'info');
  };

  // Complete a Sale Invoice from POS — ذرّياً: فشل خصم المخزون يوقف كل شيء
  const handleCompleteSale = (sale: SaleInvoice): boolean => {
    if (sales.some(s => s.invoiceNumber === sale.invoiceNumber)) {
      showToast(`الفاتورة ${sale.invoiceNumber} مسجلة أصلاً، لم تُكرَّر.`, 'error');
      return false;
    }
    if (
      !isFiniteNonNegative(sale.finalAmount) || !isFiniteNonNegative(sale.paidAmount) ||
      !isFiniteNonNegative(sale.remainingAmount) || !isFiniteNonNegative(sale.discount) ||
      !isFiniteNonNegative(sale.tax) || sale.items.some(it => !Number.isInteger(it.quantity) || it.quantity <= 0 || !isFiniteNonNegative(it.unitPrice))
    ) {
      showToast('بيانات الفاتورة غير صالحة (مبالغ/كميات غير منتهية أو سالبة): لم تُحفظ الفاتورة.', 'error');
      return false;
    }
    if (sale.remainingAmount > 0 && (!sale.entityId || !entities.some(e => e.id === sale.entityId))) {
      showToast('يوجد دين على الفاتورة والحساب غير موجود: لم تُحفظ الفاتورة حتى لا يضيع الدين.', 'error');
      return false;
    }
    const saleWithShift: SaleInvoice = {
      ...sale,
      shiftId: currentShift?.id,
      cashAmount: sale.cashAmount ?? (sale.paymentMethod === 'cash' ? sale.paidAmount : 0),
      cardAmount: sale.cardAmount ?? (sale.paymentMethod === 'card' ? sale.paidAmount : 0),
      status: sale.status || 'completed',
    };
    const applied = applySaleToMedicines(medicines, saleWithShift.items, {
      invoiceNumber: saleWithShift.invoiceNumber,
      actor: saleWithShift.cashierName,
    });
    if (applied.failures.length > 0) {
      // لا فاتورة ولا دين ولا أثر وردية عند فشل الخصم
      showToast(`لم تُحفظ الفاتورة: تعذّر خصم المخزون. ${applied.failures.join(' ')}`, 'error');
      return false;
    }
    const finalSale: SaleInvoice = { ...saleWithShift, items: applied.items };
    setMedicines(applied.medicines);
    setMovements(prev => [...prev, ...applied.movements]);
    setSales(prev => [finalSale, ...prev]);
    if (finalSale.entityId && finalSale.remainingAmount > 0) {
      handleAddTransaction(
        finalSale.entityId,
        finalSale.remainingAmount,
        'invoice',
        'debit',
        `فاتورة مبيعات آجل رقم ${finalSale.invoiceNumber}`,
        finalSale.invoiceNumber,
        { cashEffect: 0 }
      );
    }
    if (!currentShift && (finalSale.cashAmount || 0) > 0) {
      showToast('تنبيه: بيع نقدي بلا وردية مفتوحة — لن يدخل درج أي وردية.', 'info');
    }
    return true;
  };

  // مرتجع زبون / إلغاء فاتورة بيع: يعكس المخزون والنقد/الدين والوردية بسجل تدقيق
  const handleCustomerReturn = (
    invoiceId: string,
    requested: CustomerReturnRequestLine[],
    reason: string
  ): { ok: boolean; error?: string } => {
    if (currentRole === 'pharmacist' || currentRole === 'accountant') {
      return { ok: false, error: 'مرتجع الزبائن وإلغاء الفواتير يتطلب صلاحية المدير.' };
    }
    const invoice = sales.find(x => x.id === invoiceId);
    if (!invoice) return { ok: false, error: 'الفاتورة غير موجودة.' };
    const result = applyCustomerReturn(medicines, invoice, requested, { actor: actorName() });
    if (!result.ok) return { ok: false, error: result.errors.join(' ') };
    const settle = settleCustomerReturn(invoice, result.totalAmount);
    const returnRecord = {
      id: uid('sret'),
      date: localDateTimeString(),
      items: result.lines,
      totalAmount: result.totalAmount,
      cashRefund: settle.cashRefund,
      debtReduction: settle.debtReduction,
      otherRefund: settle.otherRefund,
      actor: actorName(),
      reason: reason || undefined,
      shiftId: currentShift?.id,
    };
    const updatedInvoice: SaleInvoice = {
      ...result.invoice,
      remainingAmount: round2(Math.max(0, invoice.remainingAmount - settle.debtReduction)),
      paidAmount: round2(Math.max(0, invoice.paidAmount - settle.cashRefund - settle.otherRefund)),
      cashAmount: round2(Math.max(0, (invoice.cashAmount ?? (invoice.paymentMethod === 'cash' ? invoice.paidAmount : 0)) - settle.cashRefund)),
      paymentStatus:
        result.invoice.status === 'returned'
          ? 'paid'
          : round2(Math.max(0, invoice.remainingAmount - settle.debtReduction)) === 0
            ? 'paid'
            : invoice.paidAmount - settle.cashRefund - settle.otherRefund > 0
              ? 'partial'
              : 'unpaid',
      returns: [...(invoice.returns || []), returnRecord],
    };
    setMedicines(result.medicines);
    setMovements(prev => [...prev, ...result.movements]);
    setSales(prev => prev.map(x => (x.id === invoice.id ? updatedInvoice : x)));
    if (invoice.entityId && settle.debtReduction > 0) {
      const entity = entities.find(e => e.id === invoice.entityId);
      handleAddTransaction(
        invoice.entityId,
        settle.debtReduction,
        'return',
        entity ? returnDirectionFor(entity.type) : 'credit',
        `مرتجع زبون من فاتورة ${invoice.invoiceNumber}${reason ? ' - ' + reason : ''}`,
        invoice.invoiceNumber,
        { cashEffect: 0 }
      );
    }
    AuditService.log(
      result.invoice.status === 'returned' ? 'إلغاء فاتورة بيع (مرتجع كامل)' : 'مرتجع زبون',
      `${invoice.invoiceNumber}: قيمة ${result.totalAmount}، نقد مُعاد ${settle.cashRefund}، تخفيض دين ${settle.debtReduction}${reason ? '، السبب: ' + reason : ''}`,
      actorName()
    );
    const warn = result.warnings.length ? ` ${result.warnings.join(' ')}` : '';
    showToast(`تم تسجيل المرتجع بقيمة ${result.totalAmount}.${warn}`, result.warnings.length ? 'info' : 'success');
    return { ok: true };
  };

  // Inventory handlers
  const handleAddMedicine = (newMed: Omit<Medicine, 'id'>) => {
    const id = uid('med');
    const med: Medicine = normalizeMedicine({ ...newMed, id } as Medicine);
    setMedicines(prev => [med, ...prev]);
    if (med.stockQuantity > 0) {
      setMovements(prev => [
        ...prev,
        makeMovement({ med, type: 'initial', packsDelta: med.stockQuantity, batchNumber: med.batchNumber, note: 'رصيد افتتاحي عند إضافة الصنف', actor: actorName() }),
      ]);
    }
  };

  const handleUpdateMedicine = (updatedMed: Medicine) => {
    const old = medicines.find(m => m.id === updatedMed.id);
    const next = normalizeMedicine(updatedMed);
    setMedicines(prev => prev.map(m => (m.id === next.id ? next : m)));
    if (old) {
      const delta = next.stockQuantity - old.stockQuantity;
      if (delta !== 0) {
        setMovements(prev => [
          ...prev,
          makeMovement({ med: next, type: 'adjustment', packsDelta: delta, note: 'تعديل يدوي من شاشة الصنف', actor: actorName() }),
        ]);
        AuditService.log('تعديل كمية', `${next.tradeName}: ${old.stockQuantity} → ${next.stockQuantity}`, actorName());
      }
      if (old.sellPrice !== next.sellPrice || old.purchasePrice !== next.purchasePrice) {
        AuditService.log(
          'تعديل سعر',
          `${next.tradeName}: بيع ${old.sellPrice}→${next.sellPrice}، تكلفة ${old.purchasePrice}→${next.purchasePrice}`,
          actorName()
        );
      }
    }
  };

  const handleDeleteMedicine = (id: string) => {
    const med = medicines.find(m => m.id === id);
    if (med) {
      AuditService.log('حذف صنف', `${med.tradeName} (الكمية ${med.stockQuantity})`, actorName());
      if (med.stockQuantity > 0) {
        setMovements(prev => [
          ...prev,
          makeMovement({ med, type: 'write_off', packsDelta: -med.stockQuantity, note: 'حذف الصنف من النظام', actor: actorName() }),
        ]);
      }
    }
    setMedicines(prev => prev.filter(m => m.id !== id));
  };

  const handleBulkImportMedicines = (newMeds: Medicine[], updatedMeds: Medicine[]) => {
    const normalizedNew = normalizeMedicines(newMeds);
    const normalizedUpd = normalizeMedicines(updatedMeds);
    const oldById = new Map(medicines.map(m => [m.id, m]));
    const moves: StockMovement[] = [];
    for (const m of normalizedNew) {
      if (m.stockQuantity > 0)
        moves.push(makeMovement({ med: m, type: 'initial', packsDelta: m.stockQuantity, note: 'استيراد من Excel', actor: actorName() }));
    }
    for (const m of normalizedUpd) {
      const o = oldById.get(m.id);
      const d = o ? m.stockQuantity - o.stockQuantity : 0;
      if (d !== 0) moves.push(makeMovement({ med: m, type: 'adjustment', packsDelta: d, note: 'تحديث من استيراد Excel', actor: actorName() }));
    }
    setMedicines(prev => {
      const updatedMap = new Map(normalizedUpd.map(m => [m.id, m]));
      const updatedList = prev.map(m => updatedMap.get(m.id) || m);
      return [...normalizedNew, ...updatedList];
    });
    if (moves.length) setMovements(prev => [...prev, ...moves]);
    AuditService.log('استيراد Excel', `جديد ${normalizedNew.length}، محدَّث ${normalizedUpd.length}`, actorName());
  };

  // إخراج مخزون: مرتجع لشركة أو إتلاف (عبوات وسائب) — ذرّي وبصوت عالٍ عند أي خطأ
  const handleRemoveStock = (
    items: { medicineId: string; batchId: string; packs: number; looseUnits?: number }[],
    kind: 'supplier_return' | 'write_off',
    opts: { entityId?: string; note?: string } = {}
  ): { ok: boolean; error?: string; value: number } => {
    if (kind === 'supplier_return' && opts.entityId && !entities.some(e => e.id === opts.entityId)) {
      return { ok: false, error: 'الشركة المختارة غير موجودة في الحسابات: لم يُنفَّذ المرتجع.', value: 0 };
    }
    const seen = new Set<string>();
    for (const it of items) {
      const key = `${it.medicineId}|${it.batchId}`;
      if (seen.has(key)) return { ok: false, error: 'تشغيلة مكررة في العملية: تُخصم كل تشغيلة مرة واحدة فقط.', value: 0 };
      seen.add(key);
    }
    let working = [...medicines];
    const moves: StockMovement[] = [];
    let value = 0;
    for (const it of items) {
      const idx = working.findIndex(m => m.id === it.medicineId);
      if (idx < 0) return { ok: false, error: 'صنف غير موجود في المخزون: لم تُنفَّذ العملية.', value: 0 };
      let med = normalizeMedicine(working[idx]);
      const batch = med.batches?.find(b => b.id === it.batchId);
      const looseEntry = med.looseBatches?.find(l => l.batchId === it.batchId);
      let itemValue = 0;
      if (it.packs > 0) {
        const r = removeFromBatch(med, it.batchId, it.packs);
        if (!r.ok || !r.medicine) return { ok: false, error: r.error, value: 0 };
        med = r.medicine;
        itemValue += round2(it.packs * (batch?.purchasePrice || 0));
      } else if (!Number.isInteger(it.packs) || it.packs < 0) {
        return { ok: false, error: 'كمية العبوات غير صالحة.', value: 0 };
      }
      const looseQty = it.looseUnits || 0;
      if (looseQty > 0) {
        const r = removeLooseUnits(med, it.batchId, looseQty);
        if (!r.ok || !r.medicine) return { ok: false, error: r.error, value: 0 };
        med = r.medicine;
        itemValue += r.value;
      } else if (!Number.isInteger(looseQty) || looseQty < 0) {
        return { ok: false, error: 'كمية السائب غير صالحة.', value: 0 };
      }
      if (it.packs === 0 && looseQty === 0) continue;
      working[idx] = med;
      value += round2(itemValue);
      moves.push(
        makeMovement({
          med,
          type: kind,
          packsDelta: -it.packs,
          unitsDelta: -looseQty,
          batchNumber: batch?.batchNumber || looseEntry?.batchNumber,
          note: opts.note || (kind === 'supplier_return' ? 'مرتجع لشركة' : 'إتلاف'),
          actor: actorName(),
          costValue: round2(itemValue),
        })
      );
    }
    value = round2(value);
    setMedicines(working);
    setMovements(prev => [...prev, ...moves]);
    AuditService.log(
      kind === 'supplier_return' ? 'مرتجع لشركة' : 'إتلاف أصناف',
      `${items.length} تشغيلة بقيمة تكلفة ${value}${opts.note ? ' - ' + opts.note : ''}`,
      actorName()
    );
    if (kind === 'supplier_return' && opts.entityId && value > 0) {
      const entity = entities.find(e => e.id === opts.entityId);
      const recorded = handleAddTransaction(
        opts.entityId, value, 'return',
        entity ? returnDirectionFor(entity.type) : 'debit',
        `مرتجع أدوية للشركة${opts.note ? ' - ' + opts.note : ''}`,
        uid('RET').toUpperCase().slice(0, 14),
        { cashEffect: 0 }
      );
      if (!recorded) showToast('نُفّذ المرتجع مخزونياً لكن تعذّر تسجيل رصيده على حساب الشركة: راجعه يدوياً.', 'error');
    }
    return { ok: true, value };
  };

  // تسوية جرد: عبوات وسائب، تحقق صارم، وقيمة فرق بالتكلفة للربح الصافي
  const handleStocktake = (
    counts: { medicineId: string; batchId: string; counted: number; loose?: boolean }[]
  ): number => {
    const errors = validateStocktakeCounts(counts);
    if (errors.length) {
      showToast(`لم تُطبَّق تسوية الجرد: ${errors.join(' ')}`, 'error');
      return 0;
    }
    let working = [...medicines];
    const moves: StockMovement[] = [];
    for (const c of counts) {
      const idx = working.findIndex(m => m.id === c.medicineId);
      if (idx < 0) {
        showToast('صنف في الجرد غير موجود في المخزون: لم تُطبَّق التسوية.', 'error');
        return 0;
      }
      const before = normalizeMedicine(working[idx]);
      if (c.loose) {
        const entry = before.looseBatches?.find(l => l.batchId === c.batchId);
        const r = setLooseQuantity(before, c.batchId, c.counted);
        if (!r) {
          showToast(`سائب "${before.tradeName}" المعدود بلا تشغيلة أصلية: لا يُسوّى تلقائياً.`, 'error');
          return 0;
        }
        if (r.delta === 0) continue;
        working[idx] = r.medicine;
        moves.push(makeMovement({
          med: before, type: 'stocktake', packsDelta: 0, unitsDelta: r.delta,
          batchNumber: entry?.batchNumber,
          note: `جرد سائب: النظام ${entry?.units ?? 0} ← المعدود ${c.counted}`,
          actor: actorName(), costValue: round2(-r.valueDelta),
        }));
      } else {
        const batch = before.batches?.find(b => b.id === c.batchId);
        if (!batch) {
          showToast(`تشغيلة في جرد "${before.tradeName}" غير موجودة: لم تُطبَّق التسوية.`, 'error');
          return 0;
        }
        const r = setBatchQuantity(before, c.batchId, c.counted);
        if (!r || r.delta === 0) continue;
        working[idx] = r.medicine;
        moves.push(makeMovement({
          med: before, type: 'stocktake', packsDelta: r.delta,
          batchNumber: batch.batchNumber,
          note: `جرد: النظام ${batch.quantity} ← المعدود ${c.counted}`,
          actor: actorName(), costValue: round2(-r.delta * batch.purchasePrice),
        }));
      }
    }
    if (moves.length) {
      setMedicines(working);
      setMovements(prev => [...prev, ...moves]);
      AuditService.log('تسوية جرد', `${moves.length} سطر جرد عُدِّلت كمياته`, actorName());
    }
    return moves.length;
  };

  // فاتورة شراء: تحقق كامل وذرّية مال+مخزون ومنع تكرار
  const handleAddPurchase = (inv: PurchaseInvoice): boolean => {
    const errors = validatePurchase(inv, { medicines, entities, existing: purchases });
    if (errors.length) {
      showToast(`لم تُسجَّل فاتورة الشراء: ${errors.join(' ')}`, 'error');
      return false;
    }
    const applied = applyPurchaseToMedicines(medicines, inv);
    if (!applied.ok) {
      showToast(`لم تُسجَّل فاتورة الشراء: ${applied.errors.join(' ')}`, 'error');
      return false;
    }
    setMedicines(applied.medicines);
    setMovements(prev => [...prev, ...applied.movements]);
    setPurchases(prev => [inv, ...prev]);
    if (inv.remainingAmount > 0) {
      handleAddTransaction(inv.supplierId, inv.remainingAmount, 'purchase', 'credit',
        `فاتورة شراء ${inv.number}${inv.supplierInvoiceNumber ? ' (فاتورة المورد ' + inv.supplierInvoiceNumber + ')' : ''}`,
        inv.number, { cashEffect: 0 });
    }
    showToast(`تم تسجيل فاتورة الشراء ${inv.number} وإدخال الأصناف إلى المخزون`, 'success');
    return true;
  };

  // الورديات: معادلة درج كاملة ورفض السالب
  const handleOpenShift = (openingCash: number) => {
    if (currentShift) return;
    const err = validateShiftCash(openingCash, 'رصيد افتتاح الوردية');
    if (err) { showToast(err, 'error'); return; }
    const sh: Shift = { id: uid('shift'), cashierName: actorName(), openedAt: new Date().toISOString(), openingCash: round2(openingCash) };
    setShifts(prev => [sh, ...prev]);
    showToast('تم فتح الوردية', 'success');
  };

  const handleCloseShift = (counted: number, notes: string) => {
    if (!currentShift) return;
    const err = validateShiftCash(counted, 'النقد المعدود');
    if (err) { showToast(err, 'error'); return; }
    const breakdown = shiftCashBreakdown(currentShift, { sales, expenses, transactions });
    const closed: Shift = {
      ...currentShift,
      closedAt: new Date().toISOString(),
      countedCash: round2(counted),
      expectedCash: breakdown.expectedCash,
      difference: round2(counted - breakdown.expectedCash),
      cashBreakdown: breakdown,
      notes,
    };
    setShifts(prev => prev.map(sh => (sh.id === closed.id ? closed : sh)));
    AuditService.log('إغلاق وردية', `المتوقع ${breakdown.expectedCash} (مبيعات نقدية ${breakdown.cashSales}، مرتجعات ${breakdown.cashRefunds}، مصاريف نقدية ${breakdown.cashExpenses}، تحصيل ديون ${breakdown.debtCollections}، دفعات شركات ${breakdown.supplierPayments})، المعدود ${closed.countedCash}، الفرق ${closed.difference}`, actorName());
    showToast(`تم إغلاق الوردية. الفرق: ${closed.difference}`, closed.difference === 0 ? 'success' : 'info');
  };

  // Expenses handlers
  const handleAddExpense = (newExp: Omit<Expense, 'id'>) => {
    if (!(newExp.amount > 0) || !Number.isFinite(newExp.amount)) {
      showToast('مبلغ المصروف يجب أن يكون رقماً أكبر من صفر.', 'error');
      return;
    }
    const exp: Expense = {
      ...newExp,
      amount: round2(newExp.amount),
      paymentMethod: newExp.paymentMethod || 'cash',
      shiftId: newExp.shiftId ?? currentShift?.id,
      id: uid('exp'),
    };
    setExpenses(prev => [exp, ...prev]);
  };

  const handleDeleteExpense = (id: string) => {
    const target = expenses.find(e => e.id === id);
    if (target) AuditService.log('حذف مصروف', `${target.title}: ${target.amount}`, actorName());
    setExpenses(prev => prev.filter(e => e.id !== id));
  };

  // Backup & Restore
  const handleExportBackup = () => {
    const json = AppStorage.exportFullBackup();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `نسخة_فارما_برو_${localDateString()}.json`;
    link.click();
    URL.revokeObjectURL(url);
    AppStorage.markBackupDone();
  };

  const handleImportBackup = (jsonString: string): boolean => {
    const ok = AppStorage.importFullBackup(jsonString);
    if (ok) {
      setEntities(AppStorage.getEntities());
      setMedicines(AppStorage.getMedicines());
      setSales(AppStorage.getSales());
      setTransactions(AppStorage.getTransactions());
      setExpenses(AppStorage.getExpenses());
      setSettings(AppStorage.getSettings());
      setPurchases(AppStorage.getPurchases());
      setMovements(AppStorage.getMovements());
      setShifts(AppStorage.getShifts());
      AuditService.log('استعادة نسخة احتياطية', 'استُبدلت البيانات الحالية بنسخة احتياطية', actorName());
    }
    return ok;
  };

  const handleResetData = () => {
    AppStorage.resetToDefault();
    setEntities(AppStorage.getEntities());
    setMedicines(AppStorage.getMedicines());
    setSales(AppStorage.getSales());
    setTransactions(AppStorage.getTransactions());
    setExpenses(AppStorage.getExpenses());
    setSettings(AppStorage.getSettings());
    setPurchases(AppStorage.getPurchases());
    setMovements(AppStorage.getMovements());
    setShifts(AppStorage.getShifts());
    AuditService.log('مسح بيانات الصيدلية', 'تم مسح كل البيانات', actorName());
  };

  const handleLoadDemo = () => {
    AppStorage.loadDemoData();
    setEntities(AppStorage.getEntities());
    setMedicines(AppStorage.getMedicines());
    setSales(AppStorage.getSales());
    setTransactions(AppStorage.getTransactions());
    setExpenses(AppStorage.getExpenses());
    setPurchases([]);
    setMovements([]);
    setShifts([]);
    AuditService.log('تحميل بيانات تجريبية', 'استُبدلت البيانات الحالية ببيانات تجريبية', actorName());
  };

  // Open entity ledger from anywhere
  const handleOpenEntityLedger = (entity: Entity) => {
    setSelectedEntityForLedger(entity);
  };

  // Super Admin Handlers
  // السوبر أدمن لا يُفتح بزر: يتطلب PIN السوبر أدمن عبر شاشة القفل
  const handleOpenSuperAdmin = () => {
    if (currentRole === 'super_admin') {
      setCurrentTab('super_admin');
      return;
    }
    setIsLocked(true);
    showToast('أدخل رمز السوبر أدمن للمتابعة إلى تنشيط النسخة.', 'info');
  };

  const handleClearSalesAndLedgers = () => {
    setSales([]);
    setTransactions([]);
    AppStorage.saveSales([]);
    AppStorage.saveTransactions([]);
  };

  // تطبيق نتيجة مزامنة مدمجة (محلي + سحابي) على الحالة والتخزين.
  // الحفظ هنا بلا تتبع حذف: ما غاب من النتيجة حُذف أصلاً بشاهد حذف.
  const handleApplyImportedData = (
    data: {
      entities: Entity[];
      medicines: Medicine[];
      sales: SaleInvoice[];
      transactions: FinancialTransaction[];
      expenses: Expense[];
      purchases?: PurchaseInvoice[];
      movements?: StockMovement[];
      shifts?: Shift[];
      settings?: AppSettings;
      tombstones?: import('./types').SyncTombstone[];
    },
    instanceId?: string
  ) => {
    const activeId = InstanceService.getActiveInstanceId();
    // نتيجة مزامنة صيدلية أخرى لا تُطبَّق على الواجهة الحالية أبداً
    if (instanceId && instanceId !== activeId) return;
    // دمج مع أحدث تخزين محلي بدل الاستبدال: بيع/تعديل حدث أثناء
    // المزامنة يبقى، والوارد يحتفظ بطابعه الأصلي (preserveStamps)
    // فلا تُعاد ختم نسخة أقدم كتعديل الآن.
    let tombstones = mergeTombstones(AppStorage.getTombstones(activeId), data.tombstones || []);
    const mergeCol = <T extends { id: string; updatedAt?: string; version?: number }>(
      collection: import('./types').SyncCollectionName,
      current: T[],
      incoming: T[] | undefined,
      appendOnly = false
    ): T[] => {
      if (!incoming) return current;
      if (appendOnly) return mergeRecords(current, incoming).merged;
      const res = mergeWithTombstones(collection, current, incoming, tombstones, []);
      tombstones = res.tombstones;
      return res.visible;
    };
    const currentEntities = AppStorage.getEntities(activeId);
    const currentTransactions = AppStorage.getTransactions(activeId);
    const currentMedicines = AppStorage.getMedicines(activeId);
    const currentMovements = AppStorage.getMovements(activeId);
    const mergedTransactions = mergeCol('transactions', currentTransactions, data.transactions);
    const mergedMovements = mergeCol('movements', currentMovements, data.movements, true);
    const mergedPurchases = mergeCol('purchases', AppStorage.getPurchases(activeId), data.purchases);
    const mergedEntities = reconcileEntityBalances(
      currentEntities, data.entities,
      mergeCol('entities', currentEntities, data.entities),
      currentTransactions, data.transactions, mergedTransactions
    );
    const mergedMedicines = normalizeMedicines(
      reconcileMedicineStock(
        currentMedicines, data.medicines,
        mergeCol('medicines', currentMedicines, normalizeMedicines(data.medicines)),
        currentMovements, data.movements || [], mergedMovements, mergedPurchases
      ).medicines
    );
    const mergedSales = mergeCol('sales', AppStorage.getSales(activeId), data.sales);
    const mergedExpenses = mergeCol('expenses', AppStorage.getExpenses(activeId), data.expenses);
    const mergedShifts = mergeCol('shifts', AppStorage.getShifts(activeId), data.shifts);
    const opts = { trackDeletions: false, preserveStamps: true };
    setEntities(mergedEntities);
    setMedicines(mergedMedicines);
    setSales(mergedSales);
    setTransactions(mergedTransactions);
    setExpenses(mergedExpenses);
    setPurchases(mergedPurchases);
    setMovements(mergedMovements);
    setShifts(mergedShifts);
    AppStorage.saveEntities(mergedEntities, activeId, opts);
    AppStorage.saveMedicines(mergedMedicines, activeId, opts);
    AppStorage.saveSales(mergedSales, activeId, opts);
    AppStorage.saveTransactions(mergedTransactions, activeId, opts);
    AppStorage.saveExpenses(mergedExpenses, activeId, opts);
    AppStorage.savePurchases(mergedPurchases, activeId, opts);
    AppStorage.saveMovements(mergedMovements, activeId, opts);
    AppStorage.saveShifts(mergedShifts, activeId, opts);
    AppStorage.saveTombstones(tombstones, activeId);
    if (data.settings) {
      const mergedSettings = mergeSettings(
        AppStorage.getSettings(activeId),
        sanitizeSettingsForSync(data.settings)
      );
      setSettings(mergedSettings);
      AppStorage.saveSettings(mergedSettings, activeId, { preserveStamps: true });
    }
  };

  // Check license expiry
  const isLicenseExpired =
    !settings.license?.isActivated ||
    (settings.license?.planType !== 'lifetime' &&
      (settings.license?.expiryDate || '2099-12-31').slice(0, 10) < localDateString());

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-100 flex flex-col font-sans selection:bg-cyan-500 selection:text-white transition-colors duration-300">
      {/* Splash Screen intro on load */}
      {showSplash && (
        <SplashScreen onDismiss={() => setShowSplash(false)} autoClose={true} />
      )}

      {/* First-Time Security Setup Wizard (شاشة أول تشغيل لتعيين كلمة مرور و PIN قويين) */}
      {!settings.isSetupCompleted && !settings.pincodeHash && !settings.adminPasswordHash && (
        <FirstTimeSetupModal
          isOpen={!settings.isSetupCompleted && !settings.pincodeHash && !settings.adminPasswordHash}
          currentSettings={settings}
          onCompleteSetup={updated => {
            setSettings(updated);
            AppStorage.saveSettings(updated);
            showToast('🎉 تم إعداد أمان الصيدلية بنجاح وتشفير بيانات الدخول!', 'success');
          }}
        />
      )}

      {/* Lock Screen Modal - بدون أي رموز افتراضية */}
      <SecurityLockModal
        isOpen={isLocked}
        onUnlock={() => {
          setIsLocked(false);
          AppStorage.updateLastActivity();
        }}
        currentRole={currentRole}
        onRoleChange={role => {
          setCurrentRole(role);
          AppStorage.updateLastActivity();
          if (role === 'super_admin') setCurrentTab('super_admin');
        }}
        correctPin={settings.pincode}
        pincodeHash={settings.pincodeHash}
        pincodeSalt={settings.pincodeSalt}
        superAdminPin={settings.superAdminPin}
        superAdminPinHash={settings.superAdminPinHash}
        superAdminPinSalt={settings.superAdminPinSalt}
        pinRequired={settings.isPinRequired !== false}
      />

      <Suspense fallback={null}>
      {/* About Engineer Malik Hraibat Modal */}
      {showAboutModal && <AboutModal isOpen={showAboutModal} onClose={() => setShowAboutModal(false)} />}

      {/* Theme Selector Modal */}
      {showThemeModal && (
      <ThemeSelectorModal
        isOpen={showThemeModal}
        onClose={() => setShowThemeModal(false)}
        currentThemeId={currentThemeId}
        onSelectTheme={handleSelectTheme}
      />
      )}

      {/* Cross-Device Real-Time Sync & QR Pairing Modal */}
      {showDeviceSyncModal && (
      <DeviceSyncModal
        isOpen={showDeviceSyncModal}
        onClose={() => setShowDeviceSyncModal(false)}
        entities={entities}
        medicines={medicines}
        sales={sales}
        transactions={transactions}
        expenses={expenses}
        settings={settings}
        onApplyImportedData={handleApplyImportedData}
        onOpenSupabaseConfig={() => {
          setShowDeviceSyncModal(false);
          setShowSupabaseModal(true);
        }}
      />
      )}

      {/* Supabase Cloud Connection Modal */}
      {showSupabaseModal && (
      <SupabaseSyncModal
        isOpen={showSupabaseModal}
        onClose={() => setShowSupabaseModal(false)}
        entities={entities}
        medicines={medicines}
        sales={sales}
        transactions={transactions}
        expenses={expenses}
        settings={settings}
        onApplyImportedData={handleApplyImportedData}
      />
      )}

      {/* Pharmacy Workspaces & Data Isolation Manager Modal */}
      {showInstanceManagerModal && (
      <PharmacyInstanceManagerModal
        isOpen={showInstanceManagerModal}
        onClose={() => setShowInstanceManagerModal(false)}
        onInstanceSwitched={handleSwitchInstance}
        currentSettings={settings}
        currentRole={currentRole}
      />
      )}

      </Suspense>

      {/* Instance Login Modal for protected pharmacy copies */}
      {!isInstanceUnlocked && (
        <InstanceLoginModal
          isOpen={!isInstanceUnlocked}
          activeInstance={InstanceService.getActiveInstance()}
          onSuccessLogin={() => setIsInstanceUnlocked(true)}
          onOpenPharmacySwitcher={() => setShowInstanceManagerModal(true)}
        />
      )}

      {/* Top Application Header */}
      <Header
        settings={settings}
        currentRole={currentRole}
        currentThemeId={currentThemeId}
        onLock={() => {
          InstanceService.logoutInstance(InstanceService.getActiveInstanceId());
          setIsInstanceUnlocked(false);
          setIsLocked(true);
        }}
        onOpenAbout={() => setShowAboutModal(true)}
        onOpenThemeSelector={() => setShowThemeModal(true)}
        onOpenDeviceSync={() => setShowDeviceSyncModal(true)}
        onOpenInstanceManager={() => setShowInstanceManagerModal(true)}
        onToggleMobileMenu={() => setIsMobileDrawerOpen(!isMobileDrawerOpen)}
        onNewSaleShortcut={() => setCurrentTab('pos')}
        onOpenSuperAdmin={handleOpenSuperAdmin}
        onOpenSupabaseSync={() => setShowSupabaseModal(true)}
      />

      {/* تنبيه اشتراك خادمي: سماح/قرب انتهاء/انتهاء/إيقاف/حد أجهزة */}
      {serverLicenseEval &&
        !['local', 'active'].includes(serverLicenseEval.state) &&
        currentTab !== 'super_admin' && (
          <div className={`px-4 py-2 text-xs flex items-center justify-between shadow-xs border-b z-20 ${
            serverLicenseEval.canWork
              ? 'bg-amber-600 text-white border-amber-700'
              : 'bg-rose-700 text-white border-rose-800'
          }`}>
            <div className="flex items-center gap-2 font-bold">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{serverLicenseEval.messageAr}</span>
            </div>
            <span className="font-bold shrink-0">الإعدادات ← اشتراك الصيدلية</span>
          </div>
        )}

      {/* License Expiration Banner if expired and not in Super Admin view */}
      {isLicenseExpired && (!serverLicenseEval || serverLicenseEval.state === 'local') && currentTab !== 'super_admin' && (
        <div className="bg-rose-700 text-white px-4 py-2 text-xs flex items-center justify-between shadow-xs border-b border-rose-800 z-20">
          <div className="flex items-center gap-2 font-bold">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>
              تنبيه الترخيص: فترة اشتراك البرنامج منتهية أو بحاجة لتنشيط. يرجى التواصل مع المهندس مالك حريبات للتجديد.
            </span>
          </div>
          <button
            onClick={handleOpenSuperAdmin}
            className="px-3 py-1 rounded-xl bg-white text-rose-900 font-bold text-xs hover:bg-rose-50 transition-colors shrink-0 flex items-center gap-1 shadow-xs"
          >
            <Key className="w-3.5 h-3.5" />
            <span>تنشيط النسخة (سوبر أدمن)</span>
          </button>
        </div>
      )}

      {/* Main Layout Area */}
      <div className="flex-1 flex max-w-7xl w-full mx-auto">
        {/* Desktop Sidebar + Mobile Drawer */}
        <Sidebar
          currentTab={currentTab}
          onSelectTab={tab => {
            if (tab === 'super_admin') {
              handleOpenSuperAdmin();
            } else if (currentRole === 'pharmacist' && (tab === 'reports' || tab === 'settings')) {
              setIsLocked(true);
              showToast('🔒 هذا القسم يتطلب صلاحية المدير العام - أدخل الرمز السري', 'info');
            } else {
              setCurrentTab(tab);
            }
            setSelectedEntityForLedger(null);
          }}
          settings={settings}
          onOpenAbout={() => setShowAboutModal(true)}
          onOpenThemeSelector={() => setShowThemeModal(true)}
          onOpenDeviceSync={() => setShowDeviceSyncModal(true)}
          onOpenInstanceManager={() => setShowInstanceManagerModal(true)}
          currentRole={currentRole}
          onOpenSuperAdmin={handleOpenSuperAdmin}
          onSwitchRole={handleToggleRole}
          isMobileOpen={isMobileDrawerOpen}
          onCloseMobile={() => setIsMobileDrawerOpen(false)}
          nearExpiryCount={nearExpiryCount}
          lowStockCount={lowStockCount}
        />

        {/* Dynamic View Panel */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 min-w-0 pb-20 md:pb-8">
          <Suspense fallback={<div role="status" className="p-10 text-center text-sm font-bold text-slate-600">جاري التحميل...</div>}>
          {currentTab === 'dashboard' && (
            <DashboardView
              entities={entities}
              medicines={medicines}
              sales={sales}
              transactions={transactions}
              settings={settings}
              currentRole={currentRole}
              onNavigate={tab => setCurrentTab(tab)}
              onSelectEntity={handleOpenEntityLedger}
              onNewSale={() => setCurrentTab('pos')}
            />
          )}

          {currentTab === 'entities' && (
            <EntitiesView
              entities={entities}
              transactions={transactions}
              settings={settings}
              currentRole={currentRole}
              onAddEntity={handleAddEntity}
              onUpdateEntity={handleUpdateEntity}
              onDeleteEntity={handleDeleteEntity}
              onAddTransaction={handleAddTransaction}
              onUpdateTransaction={handleUpdateTransaction}
              onDeleteTransaction={handleDeleteTransaction}
              selectedEntityForLedger={selectedEntityForLedger}
              onOpenLedgerModal={handleOpenEntityLedger}
              onCloseLedgerModal={() => setSelectedEntityForLedger(null)}
            />
          )}

          {currentTab === 'transactions' && (
            <TransactionsView
              transactions={transactions}
              entities={entities}
              settings={settings}
              currentRole={currentRole}
              onAddTransaction={(entId, amt, type, dir, note, ref, customDate) => {
                const ok = handleAddTransaction(entId, amt, type, dir, note, ref, {
                  customDate: customDate ? customDate.replace('T', ' ') : undefined,
                  cashEffect: type === 'payment_in' ? amt : type === 'payment_out' ? -amt : 0,
                });
                if (ok) showToast('تم تسجيل الحركة وإعادة حساب الدفتر بنجاح', 'success');
              }}
              onUpdateTransaction={handleUpdateTransaction}
              onDeleteTransaction={handleDeleteTransaction}
              onSelectEntity={handleOpenEntityLedger}
            />
          )}

          {currentTab === 'pos' && (
            <POSView
              medicines={medicines}
              entities={entities}
              settings={settings}
              currentRole={currentRole}
              onCompleteSale={handleCompleteSale}
              onCustomerReturn={handleCustomerReturn}
              expenses={expenses}
              transactions={transactions}
              sales={sales}
              currentShift={currentShift}
              onOpenShift={handleOpenShift}
              onCloseShift={handleCloseShift}
            />
          )}

          {currentTab === 'inventory' && (
            <InventoryView
              medicines={medicines}
              settings={settings}
              currentRole={currentRole}
              onAddMedicine={handleAddMedicine}
              onUpdateMedicine={handleUpdateMedicine}
              onDeleteMedicine={handleDeleteMedicine}
              onBulkImportMedicines={handleBulkImportMedicines}
              movements={movements}
              entities={entities}
              sales={sales}
              onRemoveStock={handleRemoveStock}
              onStocktake={handleStocktake}
            />
          )}

          {currentTab === 'purchases' && (
            <PurchasesView
              medicines={medicines}
              entities={entities}
              purchases={purchases}
              settings={settings}
              currentRole={currentRole}
              onAddPurchase={handleAddPurchase}
            />
          )}

          {currentTab === 'pharmacy_care' && (
            <PharmacyCareView
              medicines={medicines}
              entities={entities}
              settings={settings}
              currentRole={currentRole}
            />
          )}

          {currentTab === 'expenses' && (
            <ExpensesView
              expenses={expenses}
              settings={settings}
              currentRole={currentRole}
              onAddExpense={handleAddExpense}
              onDeleteExpense={handleDeleteExpense}
            />
          )}

          {currentTab === 'reports' && (
            <ReportsView
              sales={sales}
              expenses={expenses}
              medicines={medicines}
              entities={entities}
              settings={settings}
              currentRole={currentRole}
              shifts={shifts}
              movements={movements}
            />
          )}

          {currentTab === 'settings' && (
            <SettingsView
              settings={settings}
              currentRole={currentRole}
              currentThemeId={currentThemeId}
              onSelectTheme={handleSelectTheme}
              onUpdateSettings={setSettings}
              onExportBackup={handleExportBackup}
              onImportBackup={handleImportBackup}
              onResetData={handleResetData}
              onLoadDemo={handleLoadDemo}
              onOpenAbout={() => setShowAboutModal(true)}
              onNavigateToSuperAdmin={handleOpenSuperAdmin}
              onOpenSupabaseSync={() => setShowSupabaseModal(true)}
              onOpenDeviceSync={() => setShowDeviceSyncModal(true)}
              onOpenInstanceManager={() => setShowInstanceManagerModal(true)}
              onNavigateToInventory={() => setCurrentTab('inventory')}
            />
          )}

          {currentTab === 'super_admin' && (
            <SuperAdminView
              settings={settings}
              entities={entities}
              medicines={medicines}
              sales={sales}
              transactions={transactions}
              onUpdateSettings={setSettings}
              onUpdateEntities={setEntities}
              onUpdateMedicines={setMedicines}
              onClearSalesAndLedgers={handleClearSalesAndLedgers}
              onExitSuperAdmin={() => {
                setCurrentRole('admin');
                setCurrentTab('dashboard');
              }}
              onOpenSupabaseSync={() => setShowSupabaseModal(true)}
            />
          )}
          </Suspense>
        </main>
      </div>

      {/* Mobile Bottom Navigation Dock for iPhone / Mobile Viewport */}
      <MobileNav
        currentTab={currentTab}
        onSelectTab={tab => {
          if (currentRole === 'pharmacist' && (tab === 'reports' || tab === 'settings' || tab === 'super_admin')) {
            setIsLocked(true);
            showToast('🔒 هذا القسم يتطلب صلاحية المدير العام - أدخل الرمز السري', 'info');
            return;
          }
          setCurrentTab(tab);
          setSelectedEntityForLedger(null);
        }}
        onOpenMenu={() => setIsMobileDrawerOpen(true)}
      />

      {/* In-app Toast Banner */}
      {toast && (
        <div className="fixed bottom-16 sm:bottom-6 right-4 sm:right-6 z-50 animate-in fade-in slide-in-from-bottom-5 duration-300 max-w-sm">
          <div
            className={`px-4 py-3 rounded-2xl shadow-2xl flex items-center gap-3 text-xs font-bold border backdrop-blur-md ${
              toast.type === 'error'
                ? 'bg-rose-900/95 text-white border-rose-700'
                : 'bg-emerald-900/95 text-white border-emerald-700'
            }`}
          >
            {toast.type === 'error' ? (
              <AlertTriangle className="w-5 h-5 text-rose-300 shrink-0" />
            ) : (
              <CheckCircle2 className="w-5 h-5 text-emerald-300 shrink-0" />
            )}
            <span className="leading-snug">{toast.message}</span>
          </div>
        </div>
      )}
    </div>
  );
}
