import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  Entity, Medicine, SaleInvoice, FinancialTransaction, Expense, AppSettings,
  PurchaseInvoice, StockMovement, Shift, AuditEntry,
  SyncCollectionName, SyncTombstone,
} from '../types';
import { AppStorage } from './storage';
import {
  mergeRecords, mergeSettings, mergeTombstones, mergeWithTombstones,
  planConditionalPush, reconcileEntityBalances, reconcileMedicineStock,
  sanitizeSettingsForSync, shouldDeleteServerRecord,
  type MergeStats, type SyncRecord,
} from './syncMerge';
import {
  SyncLock, buildShareSyncParams, configFingerprint, cursorFilter,
  dedupePagedRows, evaluateSyncBinding, needsSwitchConfirmation,
  projectRefFromUrl, resolveServerRole, validateSupabaseConfig,
} from './syncGuards';
import { InstanceService } from './instanceService';
import { normalizeServerLicense, type ServerLicense } from './licenseService';
import { normalizeMedicines } from './inventoryService';

const SUPABASE_CONFIG_KEY = 'pharma_supabase_config_v1';

export interface SupabaseConfig {
  url: string;
  anonKey: string;
  isConnected: boolean;
  lastSyncedAt?: string;
  /** ربط هذه الصيدلية بمشروعها وحسابها بعد أول مزامنة ناجحة */
  boundProjectRef?: string;
  boundOwnerId?: string;
}

export { buildShareSyncParams, needsSwitchConfirmation, validateSupabaseConfig };

/**
 * Intelligent helper to detect and fix common URL mistakes when copying from Supabase
 */
export function cleanAndValidateSupabaseUrl(rawUrl: string): {
  cleanedUrl: string;
  isFixed: boolean;
  fixReason?: string;
} {
  if (!rawUrl) return { cleanedUrl: '', isFixed: false };
  let url = rawUrl.trim();

  // Strip wrapping quotes if any
  url = url.replace(/^['"]+|['"]+$/g, '');

  // 1. Detect if user pasted the dashboard project URL from the browser bar:
  // e.g. https://supabase.com/dashboard/project/cgzrmyr26bldlid6iftzcx
  // or https://supabase.com/dashboard/project/cgzrmyr26bldlid6iftzcx/settings/api
  const dashboardMatch = url.match(/supabase\.com\/dashboard\/project\/([a-zA-Z0-9_-]+)/i);
  if (dashboardMatch && dashboardMatch[1]) {
    const projectRef = dashboardMatch[1];
    return {
      cleanedUrl: `https://${projectRef}.supabase.co`,
      isFixed: true,
      fixReason: `تم استخراج رمز المشروع (${projectRef}) من رابط لوحة التحكم وتحويله لرابط الـ API الصحيح تلقائياً.`,
    };
  }

  // 2. Detect if user pasted a postgres connection URL: postgresql://postgres:...@db.xxx.supabase.co:5432/postgres
  const dbMatch = url.match(/db\.([a-zA-Z0-9_-]+)\.supabase\.co/i);
  if (dbMatch && dbMatch[1]) {
    const projectRef = dbMatch[1];
    return {
      cleanedUrl: `https://${projectRef}.supabase.co`,
      isFixed: true,
      fixReason: `تم استخراج رمز المشروع (${projectRef}) من رابط قاعدة البيانات وتحويله لرابط الـ API الصحيح.`,
    };
  }

  // 3. Detect if user entered just the 20-character project ref (e.g. cgzrmyr26bldlid6iftzcx)
  if (/^[a-zA-Z0-9_-]{15,30}$/.test(url)) {
    return {
      cleanedUrl: `https://${url}.supabase.co`,
      isFixed: true,
      fixReason: `تم تحويل رمز المشروع المدخل إلى رابط كامل: https://${url}.supabase.co`,
    };
  }

  let wasFixed = false;
  let fixReason = '';

  // 4. Ensure https:// prefix
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    url = 'https://' + url;
    wasFixed = true;
    fixReason = 'تمت إضافة https:// للرابط.';
  }

  // 5. Clean extra trailing paths: e.g. /rest/v1, /auth/v1, /settings/api, /editor, etc.
  if (url.includes('.supabase.co')) {
    const domainMatch = url.match(/(https:\/\/[a-zA-Z0-9_-]+\.supabase\.co)/i);
    if (domainMatch && domainMatch[1]) {
      if (domainMatch[1] !== url) {
        url = domainMatch[1];
        wasFixed = true;
        fixReason = 'تمت إزالة المسارات والزوائد وحفظ الرابط الأساسي فقط.';
      }
    }
  }

  // Clean trailing slashes
  url = url.replace(/\/+$/, '');

  return {
    cleanedUrl: url,
    isFixed: wasFixed,
    fixReason: wasFixed ? fixReason : undefined,
  };
}

/**
 * مخطط Supabase الآمن (الإصدار 3): مزامنة كاملة متعددة الأجهزة.
 * السكربت آمن لإعادة التشغيل (idempotent): يعمل على مشروع جديد،
 * ويُرقّي مشروعاً بالإصدار 2 (يضيف الجداول والأعمدة والسياسات الناقصة).
 * كل صيدلية = حساب Supabase، وكل صف يحمل owner_id، وRLS يمنع رؤية
 * بيانات الغير، ودور anon بلا أي صلاحية.
 * ملاحظة: لا يوجد trigger يختم updated_at من الخادم عمداً؛ ختم الجهاز
 * الذي عدّل السجل هو المرجع لترتيب التعديلات دون إنترنت.
 */
export const SUPABASE_SQL_SCHEMA = `-- ========================================================
-- فارما برو - مخطط قاعدة البيانات الآمن (الإصدار 3)
-- مزامنة كاملة متعددة الأجهزة + RLS مالك-فقط
-- شغّل هذا السكربت كاملاً في SQL Editor (آمن لإعادة التشغيل والترقية من الإصدار 2)
-- ========================================================

-- 1. الكيانات والحسابات
CREATE TABLE IF NOT EXISTS entities (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  address TEXT,
  current_balance NUMERIC(12, 2) DEFAULT 0.00,
  credit_limit NUMERIC(12, 2) DEFAULT 0.00,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 2. الأدوية والمخزون
CREATE TABLE IF NOT EXISTS medicines (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  barcode TEXT NOT NULL,
  trade_name TEXT NOT NULL,
  generic_name TEXT,
  category TEXT,
  unit TEXT,
  stock_quantity INTEGER DEFAULT 0,
  min_quantity INTEGER DEFAULT 5,
  purchase_price NUMERIC(12, 2) NOT NULL,
  sell_price NUMERIC(12, 2) NOT NULL,
  batch_number TEXT,
  expiry_date DATE NOT NULL,
  manufacturer TEXT,
  batches JSONB NOT NULL DEFAULT '[]'::jsonb,
  dosage_form TEXT,
  strength TEXT,
  requires_prescription BOOLEAN DEFAULT FALSE,
  is_controlled BOOLEAN DEFAULT FALSE,
  units_per_pack INTEGER DEFAULT 1,
  sub_unit_name TEXT,
  sub_unit_price NUMERIC(12, 2),
  loose_units INTEGER DEFAULT 0,
  min_sell_price NUMERIC(12, 2),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 3. فواتير المبيعات
CREATE TABLE IF NOT EXISTS sales (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  date TEXT NOT NULL,
  entity_id TEXT,
  entity_name TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_amount NUMERIC(12, 2) NOT NULL,
  discount NUMERIC(12, 2) DEFAULT 0.00,
  tax NUMERIC(12, 2) DEFAULT 0.00,
  final_amount NUMERIC(12, 2) NOT NULL,
  paid_amount NUMERIC(12, 2) DEFAULT 0.00,
  remaining_amount NUMERIC(12, 2) DEFAULT 0.00,
  payment_method TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  cashier_name TEXT,
  notes TEXT,
  prescription JSONB,
  shift_id TEXT,
  change_given NUMERIC(12, 2) DEFAULT 0.00,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 4. الحركات المالية ودفتر القيود
CREATE TABLE IF NOT EXISTS financial_transactions (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  entity_id TEXT,
  entity_name TEXT,
  date TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  type TEXT NOT NULL,
  direction TEXT NOT NULL,
  balance_after NUMERIC(12, 2) NOT NULL,
  reference_number TEXT,
  note TEXT,
  recorded_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 5. المصاريف التشغيلية
CREATE TABLE IF NOT EXISTS expenses (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  date TEXT NOT NULL,
  notes TEXT,
  recorded_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 6. إعدادات الصيدلية العامة فقط (بلا PIN/كلمات مرور/ترخيص: لا تُرفع أصلاً)
CREATE TABLE IF NOT EXISTS pharmacy_settings (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL DEFAULT 'main_config',
  pharmacy_name TEXT NOT NULL,
  owner_name TEXT,
  phone TEXT,
  address TEXT,
  currency TEXT DEFAULT '₪',
  tax_rate NUMERIC(5, 2) DEFAULT 0.00,
  settings_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 7. فواتير المشتريات من الشركات/الموردين
CREATE TABLE IF NOT EXISTS purchase_invoices (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  number TEXT NOT NULL,
  supplier_id TEXT,
  supplier_name TEXT,
  supplier_invoice_number TEXT,
  date TEXT NOT NULL,
  due_date TEXT,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  subtotal NUMERIC(12, 2) DEFAULT 0.00,
  discount_percent NUMERIC(5, 2) DEFAULT 0.00,
  discount_amount NUMERIC(12, 2) DEFAULT 0.00,
  total NUMERIC(12, 2) DEFAULT 0.00,
  paid_amount NUMERIC(12, 2) DEFAULT 0.00,
  remaining_amount NUMERIC(12, 2) DEFAULT 0.00,
  recorded_by TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 8. حركات المخزون (سجل للإضافة فقط: لا تعديل ولا حذف من العميل)
CREATE TABLE IF NOT EXISTS stock_movements (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  date TEXT NOT NULL,
  medicine_id TEXT,
  medicine_name TEXT,
  type TEXT NOT NULL,
  packs_delta INTEGER DEFAULT 0,
  units_delta INTEGER DEFAULT 0,
  batch_number TEXT,
  reference TEXT,
  note TEXT,
  recorded_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 9. الورديات
CREATE TABLE IF NOT EXISTS shifts (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  cashier_name TEXT,
  opened_at TEXT NOT NULL,
  opening_cash NUMERIC(12, 2) DEFAULT 0.00,
  closed_at TEXT,
  counted_cash NUMERIC(12, 2),
  expected_cash NUMERIC(12, 2),
  difference NUMERIC(12, 2),
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 10. سجل التدقيق (للإضافة فقط: لا تعديل ولا حذف من العميل)
CREATE TABLE IF NOT EXISTS audit_log (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  id TEXT NOT NULL,
  date TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, id)
);

-- 11. شواهد الحذف: حتى ينتقل الحذف بين الأجهزة ولا يعود السجل المحذوف
CREATE TABLE IF NOT EXISTS sync_tombstones (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL,
  version BIGINT DEFAULT 1,
  PRIMARY KEY (owner_id, collection, record_id)
);

-- 12. أعضاء الصيدلية وأدوارهم على الخادم (اختياري، لحسابات موظفين منفصلة)
-- owner_id = حساب مالك الصيدلية، user_id = حساب الموظف في Supabase Auth.
-- المالك وحده يدير الأعضاء؛ العضو يرى عضويته فقط.
CREATE TABLE IF NOT EXISTS pharmacy_members (
  owner_id UUID NOT NULL DEFAULT auth.uid(),
  user_id UUID NOT NULL,
  role TEXT NOT NULL DEFAULT 'pharmacist' CHECK (role IN ('pharmacist', 'accountant', 'admin')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (owner_id, user_id)
);

-- 13. الترخيص على الخادم: العميل يقرأ فقط، والتفعيل/التجديد من لوحة
-- Supabase أو service_role حصراً (لا سياسة كتابة للمستخدمين).
CREATE TABLE IF NOT EXISTS licenses (
  owner_id UUID NOT NULL,
  plan TEXT NOT NULL DEFAULT 'trial',
  status TEXT NOT NULL DEFAULT 'trial' CHECK (status IN ('trial','active','expired','suspended')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  max_devices INTEGER NOT NULL DEFAULT 3 CHECK (max_devices > 0),
  max_users INTEGER NOT NULL DEFAULT 5 CHECK (max_users > 0),
  grace_days INTEGER NOT NULL DEFAULT 14 CHECK (grace_days >= 0),
  notes TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (owner_id)
);
-- ترقية تراخيص قائمة من مخطط أقدم (آمن لإعادة التشغيل، بلا فقدان)
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'trial';
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS max_devices INTEGER NOT NULL DEFAULT 3;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS max_users INTEGER NOT NULL DEFAULT 5;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS grace_days INTEGER NOT NULL DEFAULT 14;
UPDATE licenses SET status = CASE WHEN is_active = FALSE THEN 'suspended'
  WHEN plan = 'trial' THEN 'trial' ELSE 'active' END
  WHERE status IS NULL OR status = '';

-- أجهزة الصيدلية المسجلة على اشتراكها: العميل يسجّل جهازه فقط،
-- والحد يُفرض بمشغّل خادمي فلا يتجاوزه عميل معدّل.
CREATE TABLE IF NOT EXISTS license_devices (
  owner_id UUID NOT NULL,
  device_id TEXT NOT NULL,
  label TEXT,
  first_seen_at TIMESTAMPTZ DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (owner_id, device_id)
);

-- 14. ترقية جداول الإصدار 2: أعمدة المزامنة إن غابت
ALTER TABLE entities ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE entities ADD COLUMN IF NOT EXISTS version BIGINT DEFAULT 1;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS version BIGINT DEFAULT 1;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS version BIGINT DEFAULT 1;
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS version BIGINT DEFAULT 1;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS version BIGINT DEFAULT 1;
ALTER TABLE pharmacy_settings ADD COLUMN IF NOT EXISTS version BIGINT DEFAULT 1;

-- 15. إزالة قيود التفرد التي تكسر العمل دون إنترنت على جهازين:
-- جهازان قد ينشئان رقم فاتورة/باركود نفسه دون إنترنت؛ الدمج يحتفظ
-- بالسجلين (معرّفاهما مختلفان) بدل رفض الرفع كله. الفحص داخل
-- البرنامج ما زال يمنع التكرار على الجهاز الواحد.
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname, conrelid::regclass AS tbl
    FROM pg_constraint
    WHERE contype = 'u'
      AND conrelid IN ('public.medicines'::regclass, 'public.sales'::regclass, 'public.purchase_invoices'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
END $$;

-- 16. الأمان: تفعيل RLS ومنع المستخدم المجهول (anon) تماماً
ALTER TABLE entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE medicines ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE license_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE entities FORCE ROW LEVEL SECURITY;
ALTER TABLE medicines FORCE ROW LEVEL SECURITY;
ALTER TABLE sales FORCE ROW LEVEL SECURITY;
ALTER TABLE financial_transactions FORCE ROW LEVEL SECURITY;
ALTER TABLE expenses FORCE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE purchase_invoices FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE shifts FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
ALTER TABLE sync_tombstones FORCE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_members FORCE ROW LEVEL SECURITY;
ALTER TABLE licenses FORCE ROW LEVEL SECURITY;
ALTER TABLE license_devices FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE entities, medicines, sales, financial_transactions, expenses,
  pharmacy_settings, purchase_invoices, stock_movements, shifts, audit_log,
  sync_tombstones, pharmacy_members, licenses, license_devices FROM anon;
REVOKE ALL ON TABLE entities, medicines, sales, financial_transactions, expenses,
  pharmacy_settings, purchase_invoices, stock_movements, shifts, audit_log,
  sync_tombstones, pharmacy_members, licenses, license_devices FROM PUBLIC;
-- تصفير منح authenticated القديمة قبل إعادة منح الحد الأدنى، حتى لا
-- تبقى صلاحية كتابة قديمة على الحركات/التدقيق/الترخيص من مخطط سابق.
REVOKE ALL ON TABLE entities, medicines, sales, financial_transactions, expenses,
  pharmacy_settings, purchase_invoices, stock_movements, shifts, audit_log,
  sync_tombstones, pharmacy_members, licenses, license_devices FROM authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE entities, medicines, sales,
  financial_transactions, expenses, pharmacy_settings, purchase_invoices,
  shifts, sync_tombstones TO authenticated;
-- حركات المخزون والتدقيق: إضافة وقراءة فقط (لا تعديل ولا حذف)
REVOKE UPDATE, DELETE ON TABLE stock_movements, audit_log FROM authenticated;
GRANT SELECT, INSERT ON TABLE stock_movements, audit_log TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE pharmacy_members TO authenticated;
-- الترخيص: قراءة فقط للعميل
REVOKE INSERT, UPDATE, DELETE ON TABLE licenses FROM authenticated;
GRANT SELECT ON TABLE licenses TO authenticated;
-- الأجهزة: تسجيل/تحديث جهازك وقراءة أجهزة صيدليتك، بلا حذف لأجهزة غيرك
GRANT SELECT, INSERT, UPDATE ON TABLE license_devices TO authenticated;
REVOKE DELETE ON TABLE license_devices FROM authenticated;

-- 17. سياسات مالك-فقط: كل مستخدم يرى ويعدّل صفوفه فقط
-- تحذير مقصود وموثق: تُسقَط كل السياسات الموجودة على جداول فارما برو
-- هذه (بأي اسم، من أي مخطط قديم) قبل إعادة إنشاء سياسات المالك، لأن
-- سياسة permissive قديمة واحدة تبقى OR مع الجديدة وتكشف بيانات كل
-- الصيدليات. إن أضفت سياسات مخصصة مقصودة على هذه الجداول فأعد
-- إنشاءها بعد هذا السكربت بوعي. لا يمس هذا جداول أخرى في المشروع.
DO $$
DECLARE pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname, tablename FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('entities','medicines','sales','financial_transactions','expenses',
        'pharmacy_settings','purchase_invoices','stock_movements','shifts','audit_log',
        'sync_tombstones','pharmacy_members','licenses','license_devices')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END $$;
DROP POLICY IF EXISTS "owner_all" ON entities;
DROP POLICY IF EXISTS "owner_all" ON medicines;
DROP POLICY IF EXISTS "owner_all" ON sales;
DROP POLICY IF EXISTS "owner_all" ON financial_transactions;
DROP POLICY IF EXISTS "owner_all" ON expenses;
DROP POLICY IF EXISTS "owner_all" ON pharmacy_settings;
DROP POLICY IF EXISTS "owner_all" ON purchase_invoices;
DROP POLICY IF EXISTS "owner_all" ON stock_movements;
DROP POLICY IF EXISTS "owner_all" ON shifts;
DROP POLICY IF EXISTS "owner_all" ON audit_log;
DROP POLICY IF EXISTS "owner_all" ON sync_tombstones;
DROP POLICY IF EXISTS "owner_select" ON stock_movements;
DROP POLICY IF EXISTS "owner_insert" ON stock_movements;
DROP POLICY IF EXISTS "owner_select" ON audit_log;
DROP POLICY IF EXISTS "owner_insert" ON audit_log;
DROP POLICY IF EXISTS "members_select" ON pharmacy_members;
DROP POLICY IF EXISTS "members_manage" ON pharmacy_members;
DROP POLICY IF EXISTS "licenses_select" ON licenses;
DROP POLICY IF EXISTS "license_devices_select" ON license_devices;
DROP POLICY IF EXISTS "license_devices_write" ON license_devices;

CREATE POLICY "owner_all" ON entities FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON medicines FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON sales FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON financial_transactions FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON expenses FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON pharmacy_settings FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON purchase_invoices FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON shifts FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_all" ON sync_tombstones FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_select" ON stock_movements FOR SELECT TO authenticated USING (owner_id = auth.uid());
CREATE POLICY "owner_insert" ON stock_movements FOR INSERT TO authenticated WITH CHECK (owner_id = auth.uid());
CREATE POLICY "owner_select" ON audit_log FOR SELECT TO authenticated USING (owner_id = auth.uid());
CREATE POLICY "owner_insert" ON audit_log FOR INSERT TO authenticated WITH CHECK (owner_id = auth.uid());
CREATE POLICY "members_select" ON pharmacy_members FOR SELECT TO authenticated
  USING (owner_id = auth.uid() OR user_id = auth.uid());
CREATE POLICY "members_manage" ON pharmacy_members FOR ALL TO authenticated
  USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY "licenses_select" ON licenses FOR SELECT TO authenticated
  USING (owner_id = auth.uid()
    OR EXISTS (SELECT 1 FROM pharmacy_members m WHERE m.owner_id = licenses.owner_id AND m.user_id = auth.uid()));
CREATE POLICY "license_devices_select" ON license_devices FOR SELECT TO authenticated
  USING (owner_id = auth.uid()
    OR EXISTS (SELECT 1 FROM pharmacy_members m WHERE m.owner_id = license_devices.owner_id AND m.user_id = auth.uid()));
CREATE POLICY "license_devices_write" ON license_devices FOR ALL TO authenticated
  USING (owner_id = auth.uid()
    OR EXISTS (SELECT 1 FROM pharmacy_members m WHERE m.owner_id = license_devices.owner_id AND m.user_id = auth.uid()))
  WITH CHECK (owner_id = auth.uid()
    OR EXISTS (SELECT 1 FROM pharmacy_members m WHERE m.owner_id = license_devices.owner_id AND m.user_id = auth.uid()));

-- 18. حماية الطوابع من المستقبل ومن الكتابة فوق الأحدث:
-- طابع أبعد من 5 دقائق في المستقبل يُقصّ لوقت الخادم فلا يفوز للأبد
-- (ساعة جهاز مضبوطة خطأً)، وتحديث بطابع أقدم من الصف الحالي يُتجاهل
-- (يبقى الصف الأحدث) فلا يمحو عميل قديم/رفع غير مشروط تعديلاً أحدث.
-- التحديث بنفس الطابع مسموح (تصحيحات مشتقة كرصيد/كمية بعد الدمج).
CREATE OR REPLACE FUNCTION public.farmpro_guard_sync_stamp()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.updated_at IS NOT NULL AND NEW.updated_at > now() + interval '5 minutes' THEN
    NEW.updated_at := now();
  END IF;
  IF NEW.version IS NULL OR NEW.version < 1 THEN
    NEW.version := 1;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.updated_at IS NOT NULL THEN
    IF NEW.updated_at IS NULL OR NEW.updated_at < OLD.updated_at
       OR (NEW.updated_at = OLD.updated_at AND NEW.version < COALESCE(OLD.version, 1)) THEN
      RETURN OLD;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.farmpro_guard_tombstone_stamp()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.deleted_at > now() + interval '5 minutes' THEN
    NEW.deleted_at := now();
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.deleted_at < OLD.deleted_at THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$fn$;

-- إعدادات أمنية/أسرار لا تُحفظ على الخادم حتى لو أرسلها عميل قديم
CREATE OR REPLACE FUNCTION public.farmpro_strip_settings_secrets()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  NEW.settings_json := COALESCE(NEW.settings_json, '{}'::jsonb)
    - 'isPinRequired' - 'sessionTimeoutMinutes' - 'maxDiscountPercent'
    - 'pincode' - 'pincodeHash' - 'pincodeSalt'
    - 'superAdminPin' - 'superAdminPinHash' - 'superAdminPinSalt'
    - 'adminUsername' - 'adminPasswordHash' - 'adminPasswordSalt' - 'license';
  RETURN NEW;
END;
$fn$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['entities','medicines','sales','financial_transactions','expenses',
    'pharmacy_settings','purchase_invoices','stock_movements','shifts','audit_log'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS farmpro_guard_sync_stamp ON public.%I', t);
    EXECUTE format('CREATE TRIGGER farmpro_guard_sync_stamp BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.farmpro_guard_sync_stamp()', t);
  END LOOP;
END $$;
DROP TRIGGER IF EXISTS farmpro_guard_tombstone_stamp ON sync_tombstones;
CREATE TRIGGER farmpro_guard_tombstone_stamp BEFORE INSERT OR UPDATE ON sync_tombstones
  FOR EACH ROW EXECUTE FUNCTION public.farmpro_guard_tombstone_stamp();
DROP TRIGGER IF EXISTS farmpro_strip_settings_secrets ON pharmacy_settings;
CREATE TRIGGER farmpro_strip_settings_secrets BEFORE INSERT OR UPDATE ON pharmacy_settings
  FOR EACH ROW EXECUTE FUNCTION public.farmpro_strip_settings_secrets();

-- عضوية admin صريحة لمالكي البيانات/التراخيص الحاليين: الدور لا
-- يُستنتج من غياب العضوية بعد اليوم (لا عضوية = لا صلاحية خادمية).
INSERT INTO pharmacy_members (owner_id, user_id, role)
SELECT DISTINCT owner_id, owner_id, 'admin' FROM (
  SELECT owner_id FROM entities
  UNION SELECT owner_id FROM medicines
  UNION SELECT owner_id FROM sales
  UNION SELECT owner_id FROM licenses
) owners
ON CONFLICT (owner_id, user_id) DO NOTHING;

-- 18ب. فرض حد الأجهزة خادمياً + دالة تحقق اشتراك واحدة للعميل.
-- التفعيل/التجديد/الإيقاف من لوحة Supabase أو service_role فقط؛
-- العميل لا يكتب في licenses أبداً (لا سياسة كتابة ولا منح).
CREATE OR REPLACE FUNCTION public.farmpro_guard_device_limit()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE lim INTEGER; cnt INTEGER;
BEGIN
  SELECT max_devices INTO lim FROM licenses WHERE owner_id = NEW.owner_id;
  IF lim IS NULL THEN RETURN NEW; END IF; -- بلا ترخيص خادمي بعد: لا قفل
  IF EXISTS (SELECT 1 FROM license_devices WHERE owner_id = NEW.owner_id AND device_id = NEW.device_id) THEN
    RETURN NEW;
  END IF;
  SELECT COUNT(*) INTO cnt FROM license_devices WHERE owner_id = NEW.owner_id;
  IF cnt >= lim THEN
    RAISE EXCEPTION 'device_limit_reached' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS farmpro_guard_device_limit ON license_devices;
CREATE TRIGGER farmpro_guard_device_limit BEFORE INSERT ON license_devices
  FOR EACH ROW EXECUTE FUNCTION public.farmpro_guard_device_limit();

CREATE OR REPLACE FUNCTION public.farmpro_check_my_license()
RETURNS TABLE (
  owner_id UUID, plan TEXT, status TEXT, is_active BOOLEAN,
  starts_at TIMESTAMPTZ, expires_at TIMESTAMPTZ,
  max_devices INTEGER, max_users INTEGER, grace_days INTEGER,
  device_count BIGINT, user_count BIGINT
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  SELECT l.owner_id, l.plan, l.status, l.is_active, l.starts_at, l.expires_at,
    l.max_devices, l.max_users, l.grace_days,
    (SELECT COUNT(*) FROM license_devices d WHERE d.owner_id = l.owner_id),
    (SELECT COUNT(*) FROM pharmacy_members m WHERE m.owner_id = l.owner_id)
  FROM licenses l
  WHERE l.owner_id = auth.uid()
     OR EXISTS (SELECT 1 FROM pharmacy_members m
                WHERE m.owner_id = l.owner_id AND m.user_id = auth.uid())
  ORDER BY (l.owner_id = auth.uid()) DESC
  LIMIT 1;
$fn$;
REVOKE ALL ON FUNCTION public.farmpro_check_my_license() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.farmpro_check_my_license() TO authenticated;

-- 19. فهارس للأداء
CREATE INDEX IF NOT EXISTS idx_sales_owner_created ON sales (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_owner_invoice ON sales (owner_id, invoice_number);
CREATE INDEX IF NOT EXISTS idx_medicines_owner_expiry ON medicines (owner_id, expiry_date);
CREATE INDEX IF NOT EXISTS idx_medicines_owner_barcode ON medicines (owner_id, barcode);
CREATE INDEX IF NOT EXISTS idx_tx_owner_entity ON financial_transactions (owner_id, entity_id);
CREATE INDEX IF NOT EXISTS idx_purchases_owner_date ON purchase_invoices (owner_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_movements_owner_medicine ON stock_movements (owner_id, medicine_id);
CREATE INDEX IF NOT EXISTS idx_shifts_owner_opened ON shifts (owner_id, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_owner_date ON audit_log (owner_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_license_devices_owner ON license_devices (owner_id);
`;

/** ترقية صريحة من الإصدار 2 إلى 3 (نفس سكربت المخطط، آمن لإعادة التشغيل) */
export const SUPABASE_SYNC_UPGRADE_SQL = SUPABASE_SQL_SCHEMA;


/**
 * ترحيل من المخطط القديم (الجداول بدون owner_id وبسياسات مفتوحة).
 * مهم: خذ نسخة احتياطية أولاً. استبدل YOUR-USER-UUID بمعرّف حسابك من Authentication > Users.
 * يُشغَّل مرة واحدة، ثم شغّل سكربت المخطط الآمن (الإصدار 3) لتفعيل RLS والسياسات وجداول المزامنة الكاملة.
 */
export const SUPABASE_MIGRATION_SQL = `-- ترحيل المخطط القديم إلى النموذج الآمن
-- 1) أضف عمود المالك واملأه بمعرّف حسابك
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['entities','medicines','sales','financial_transactions','expenses','pharmacy_settings'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS owner_id UUID', t);
    EXECUTE format('UPDATE %I SET owner_id = %L WHERE owner_id IS NULL', t, 'YOUR-USER-UUID');
    EXECUTE format('ALTER TABLE %I ALTER COLUMN owner_id SET NOT NULL', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN owner_id SET DEFAULT auth.uid()', t);
  END LOOP;
END $$;

-- 1.5) أعمدة الميزات الجديدة (تشغيلات، وحدات صغرى، وصفات...)
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS batches JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS dosage_form TEXT;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS strength TEXT;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS requires_prescription BOOLEAN DEFAULT FALSE;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS is_controlled BOOLEAN DEFAULT FALSE;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS units_per_pack INTEGER DEFAULT 1;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS sub_unit_name TEXT;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS sub_unit_price NUMERIC(12, 2);
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS loose_units INTEGER DEFAULT 0;
ALTER TABLE medicines ADD COLUMN IF NOT EXISTS min_sell_price NUMERIC(12, 2);
ALTER TABLE sales ADD COLUMN IF NOT EXISTS prescription JSONB;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS shift_id TEXT;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS change_given NUMERIC(12, 2) DEFAULT 0.00;

-- 2) استبدل المفاتيح الأساسية والفريدة بمفاتيح تشمل المالك
ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_entity_id_fkey;
ALTER TABLE financial_transactions DROP CONSTRAINT IF EXISTS financial_transactions_entity_id_fkey;
ALTER TABLE entities DROP CONSTRAINT IF EXISTS entities_pkey;
ALTER TABLE medicines DROP CONSTRAINT IF EXISTS medicines_pkey;
ALTER TABLE medicines DROP CONSTRAINT IF EXISTS medicines_barcode_key;
ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_pkey;
ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_invoice_number_key;
ALTER TABLE financial_transactions DROP CONSTRAINT IF EXISTS financial_transactions_pkey;
ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_pkey;
ALTER TABLE pharmacy_settings DROP CONSTRAINT IF EXISTS pharmacy_settings_pkey;

ALTER TABLE entities ADD PRIMARY KEY (owner_id, id);
ALTER TABLE medicines ADD PRIMARY KEY (owner_id, id);
ALTER TABLE medicines ADD UNIQUE (owner_id, barcode);
ALTER TABLE sales ADD PRIMARY KEY (owner_id, id);
ALTER TABLE sales ADD UNIQUE (owner_id, invoice_number);
ALTER TABLE financial_transactions ADD PRIMARY KEY (owner_id, id);
ALTER TABLE expenses ADD PRIMARY KEY (owner_id, id);
ALTER TABLE pharmacy_settings ADD PRIMARY KEY (owner_id, id);

-- 3) احذف السياسات المفتوحة القديمة
DROP POLICY IF EXISTS "Allow anon all on entities" ON entities;
DROP POLICY IF EXISTS "Allow anon all on medicines" ON medicines;
DROP POLICY IF EXISTS "Allow anon all on sales" ON sales;
DROP POLICY IF EXISTS "Allow anon all on financial_transactions" ON financial_transactions;
DROP POLICY IF EXISTS "Allow anon all on expenses" ON expenses;
DROP POLICY IF EXISTS "Allow anon all on pharmacy_settings" ON pharmacy_settings;
-- ثم شغّل سكربت المخطط الآمن (الإصدار 3) لتفعيل RLS والسياسات الجديدة.
`;

/** سكربت إصلاح خطأ RLS (آمن): يعيد ضبط السياسات الصحيحة، ولا يفتح الجداول للعامة */
export const SUPABASE_RLS_FIX_SQL = `-- إصلاح خطأ "new row violates row-level security policy"
-- السبب الشائع: لم تسجّل الدخول بحساب Supabase داخل البرنامج، أو الجداول بالمخطط القديم.
-- 1) سجّل الدخول من نافذة الربط السحابي أولاً.
-- 2) إن استمر الخطأ: شغّل سكربت المخطط الآمن (الإصدار 3، آمن لإعادة التشغيل)، وإن كانت لديك جداول قديمة بلا owner_id فشغّل الترحيل قبله.
-- لا تعطّل RLS ولا تمنح anon صلاحيات: هذا يكشف بيانات صيدليتك لأي شخص على الإنترنت.

SELECT tablename, rowsecurity FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('entities','medicines','sales','financial_transactions','expenses','pharmacy_settings','purchase_invoices','stock_movements','shifts','audit_log','sync_tombstones','pharmacy_members','licenses');
`;


/** لقطة كل بيانات الصيدلية القابلة للمزامنة */
export interface SyncSnapshot {
  entities: Entity[];
  medicines: Medicine[];
  sales: SaleInvoice[];
  transactions: FinancialTransaction[];
  expenses: Expense[];
  purchases: PurchaseInvoice[];
  movements: StockMovement[];
  shifts: Shift[];
  audit: AuditEntry[];
  settings: AppSettings;
  tombstones: SyncTombstone[];
}

export interface SyncFailure {
  table: string;
  id?: string;
  message: string;
}

export interface SyncResult {
  success: boolean;
  message: string;
  isRlsError?: boolean;
  /** البيانات المدمجة (محلي + سحابي) بعد المزامنة */
  data?: SyncSnapshot;
  stats?: Record<string, MergeStats>;
  failures?: SyncFailure[];
  /** الصيدلية التي تخصها هذه النتيجة (لا تُطبَّق على صيدلية أخرى) */
  instanceId?: string;
  /** عدم اتساق عبر المجموعات يحتاج مراجعة (مثل بيع تجاوز المخزون) */
  inconsistencies?: number;
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};
const metaOf = (row: any): { updatedAt?: string; version?: number } => ({
  updatedAt: row.updated_at || undefined,
  version: typeof row.version === 'number' ? row.version : row.version ? num(row.version) : undefined,
});
const rowMeta = (record: SyncRecord): { updated_at: string | null; version: number } => ({
  updated_at: record.updatedAt || null,
  version: record.version || 1,
});

/**
 * جلب كل صفوف المالك بصفحات بمؤشر ثابت (ترتيب على مفتاح فريد +
 * مرشّح أكبر من آخر صف)، لا offset/range: إدخال/حذف متزامن أثناء
 * السحب لا ينزّح الصفحات فلا يتكرر صف ولا يُفوَّت. صف عُدّل بعد
 * جلبه لا يظهر حتى المزامنة التالية، لكن الرفع المشروط يمنع محوه.
 */
async function fetchAllRows(client: SupabaseClient, table: string, ownerId: string): Promise<any[]> {
  const pageSize = 1000;
  const keyFields = table === 'sync_tombstones' ? ['collection', 'record_id'] : ['id'];
  const rows: any[] = [];
  let lastRow: Record<string, unknown> | null = null;
  for (;;) {
    let query = client.from(table).select('*').eq('owner_id', ownerId);
    for (const field of keyFields) query = query.order(field, { ascending: true });
    if (lastRow) query = query.or(cursorFilter(keyFields, lastRow));
    const { data, error } = await query.limit(pageSize);
    if (error) throw new Error(error.message);
    const page = (data || []) as any[];
    rows.push(...page);
    if (page.length < pageSize) break;
    lastRow = page[page.length - 1];
  }
  return dedupePagedRows(rows, keyFields);
}

interface PushOutcome {
  failures: SyncFailure[];
  /** صفوف تغيّرت على الخادم بعد الجلب: تحتاج إعادة جلب ودمج ومحاولة */
  conflicts: number;
}

/**
 * رفع مشروط لكل جدول: إدراج الجديد فقط، وتحديث المختلف بشرط أن
 * طابع/إصدار صف الخادم ما زالا كما جُلبا. لا upsert غير مشروط أبداً
 * فلا تُكتب نسخة أقدم فوق تعديل أحدث وصل بعد الجلب. الإدراج الذي
 * يصطدم بصف أُنشئ بعد الجلب (تعارض مفتاح) يُعدّ تعارضاً لإعادة الدمج.
 * الجداول للإضافة فقط (حركات/تدقيق) تُدرج بـ ignoreDuplicates ولا تُحدَّث.
 */
async function pushConditional<T extends SyncRecord>(
  client: SupabaseClient,
  table: string,
  ownerId: string,
  fetched: T[],
  merged: T[],
  toRow: (record: T, ownerId: string) => Record<string, unknown>,
  appendOnly = false
): Promise<PushOutcome> {
  const failures: SyncFailure[] = [];
  let conflicts = 0;
  const plan = planConditionalPush(fetched, merged);

  for (let i = 0; i < plan.insert.length; i += 500) {
    const chunk = plan.insert.slice(i, i + 500).map((r) => toRow(r, ownerId));
    const { error } = appendOnly
      ? await client.from(table).upsert(chunk, { onConflict: 'owner_id,id', ignoreDuplicates: true })
      : await client.from(table).insert(chunk);
    if (!error) continue;
    // عزل الفاشل: إعادة سجلاً سجلاً حتى لا يوقف سجل واحد الباقي
    for (const row of chunk) {
      const { error: rowError } = appendOnly
        ? await client.from(table).upsert([row], { onConflict: 'owner_id,id', ignoreDuplicates: true })
        : await client.from(table).insert([row]);
      if (!rowError) continue;
      if (!appendOnly && (rowError.code === '23505' || /duplicate|unique/i.test(rowError.message || ''))) {
        conflicts++; // أُنشئ على الخادم بعد الجلب: إعادة دمج لا محو
      } else {
        failures.push({ table, id: String(row.id ?? ''), message: rowError.message });
      }
    }
  }

  if (appendOnly) {
    // سجل إضافة فقط موجود بمحتوى مختلف: لا يُعدَّل على الخادم أبداً
    for (const { record } of plan.update) {
      failures.push({
        table,
        id: record.id,
        message: 'سجل إضافة فقط موجود على الخادم بمحتوى مختلف؛ بقيت نسخة الخادم ولم تُعدَّل.',
      });
    }
    return { failures, conflicts };
  }

  for (const { record, fetched: server } of plan.update) {
    let query = client
      .from(table)
      .update(toRow(record, ownerId))
      .eq('owner_id', ownerId)
      .eq('id', record.id)
      .eq('version', server.version || 1);
    query = server.updatedAt
      ? query.eq('updated_at', server.updatedAt)
      : query.is('updated_at', null);
    const { data, error } = await query.select('id');
    if (error) {
      failures.push({ table, id: record.id, message: error.message });
    } else if (!data || data.length === 0) {
      conflicts++; // تغيّر بعد الجلب: إعادة جلب ودمج بدل الكتابة فوقه
    }
  }
  return { failures, conflicts };
}

/** رفع شواهد الحذف مشروطاً: لا يُستبدل شاهد أحدث وصل بعد الجلب */
async function pushTombstonesConditional(
  client: SupabaseClient,
  ownerId: string,
  fetched: SyncTombstone[],
  merged: SyncTombstone[]
): Promise<PushOutcome> {
  const failures: SyncFailure[] = [];
  let conflicts = 0;
  const fetchedByKey = new Map(fetched.map((t) => [`${t.collection}:${t.recordId}`, t]));
  const toRow = (t: SyncTombstone) => ({
    owner_id: ownerId,
    collection: t.collection,
    record_id: t.recordId,
    deleted_at: t.deletedAt,
    version: t.version || 1,
  });
  for (const tomb of merged) {
    const server = fetchedByKey.get(`${tomb.collection}:${tomb.recordId}`);
    if (!server) {
      const { error } = await client.from('sync_tombstones').insert([toRow(tomb)]);
      if (error) {
        if (error.code === '23505' || /duplicate|unique/i.test(error.message || '')) conflicts++;
        else failures.push({ table: 'sync_tombstones', id: tomb.recordId, message: error.message });
      }
    } else if (server.deletedAt !== tomb.deletedAt || (server.version || 1) !== (tomb.version || 1)) {
      const { data, error } = await client
        .from('sync_tombstones')
        .update(toRow(tomb))
        .eq('owner_id', ownerId)
        .eq('collection', tomb.collection)
        .eq('record_id', tomb.recordId)
        .eq('deleted_at', server.deletedAt)
        .select('record_id');
      if (error) failures.push({ table: 'sync_tombstones', id: tomb.recordId, message: error.message });
      else if (!data || data.length === 0) conflicts++;
    }
  }
  return { failures, conflicts };
}

/* ---------- تحويل السجلات إلى صفوف Supabase وبالعكس ---------- */

const entityToRow = (e: Entity, ownerId: string) => ({
  owner_id: ownerId,
  id: e.id,
  name: e.name,
  type: e.type,
  phone: e.phone || null,
  email: e.email || null,
  address: e.address || null,
  current_balance: e.currentBalance,
  credit_limit: e.creditLimit,
  notes: e.notes || null,
  ...rowMeta(e),
});
const rowToEntity = (e: any): Entity => ({
  id: e.id,
  name: e.name,
  type: e.type,
  phone: e.phone || '',
  email: e.email || '',
  address: e.address || '',
  currentBalance: num(e.current_balance),
  creditLimit: num(e.credit_limit),
  notes: e.notes || '',
  createdAt: e.created_at ? String(e.created_at).split('T')[0] : '',
  ...metaOf(e),
});

const medicineToRow = (m: Medicine, ownerId: string) => ({
  owner_id: ownerId,
  id: m.id,
  barcode: m.barcode,
  trade_name: m.tradeName,
  generic_name: m.genericName || null,
  category: m.category,
  unit: m.unit,
  stock_quantity: m.stockQuantity,
  min_quantity: m.minQuantity,
  purchase_price: m.purchasePrice,
  sell_price: m.sellPrice,
  batch_number: m.batchNumber || null,
  // عمود DATE إلزامي: تاريخ فارغ/تالف لا يجب أن يوقف مزامنة الكل
  expiry_date: /^\d{4}-\d{2}-\d{2}$/.test(m.expiryDate || '') ? m.expiryDate : '2099-12-31',
  manufacturer: m.manufacturer || null,
  batches: m.batches || [],
  dosage_form: m.dosageForm || null,
  strength: m.strength || null,
  requires_prescription: !!m.requiresPrescription,
  is_controlled: !!m.isControlled,
  units_per_pack: m.unitsPerPack || 1,
  sub_unit_name: m.subUnitName || null,
  sub_unit_price: m.subUnitPrice ?? null,
  loose_units: m.looseUnits || 0,
  min_sell_price: m.minSellPrice ?? null,
  ...rowMeta(m),
});
const rowToMedicine = (m: any): Medicine => ({
  id: m.id,
  barcode: m.barcode,
  tradeName: m.trade_name,
  genericName: m.generic_name || '',
  category: m.category,
  unit: m.unit,
  stockQuantity: m.stock_quantity || 0,
  minQuantity: m.min_quantity || 0,
  purchasePrice: num(m.purchase_price),
  sellPrice: num(m.sell_price),
  batchNumber: m.batch_number || '',
  expiryDate: m.expiry_date || '2099-12-31',
  manufacturer: m.manufacturer || '',
  batches: Array.isArray(m.batches) && m.batches.length ? m.batches : undefined,
  dosageForm: m.dosage_form || undefined,
  strength: m.strength || undefined,
  requiresPrescription: !!m.requires_prescription,
  isControlled: !!m.is_controlled,
  unitsPerPack: m.units_per_pack || 1,
  subUnitName: m.sub_unit_name || undefined,
  subUnitPrice: m.sub_unit_price != null ? num(m.sub_unit_price) : undefined,
  looseUnits: m.loose_units || 0,
  minSellPrice: m.min_sell_price != null ? num(m.min_sell_price) : undefined,
  ...metaOf(m),
});

const saleToRow = (s: SaleInvoice, ownerId: string) => ({
  owner_id: ownerId,
  id: s.id,
  invoice_number: s.invoiceNumber,
  date: s.date,
  entity_id: s.entityId || null,
  entity_name: s.entityName || null,
  items: s.items,
  total_amount: s.totalAmount,
  discount: s.discount,
  tax: s.tax,
  final_amount: s.finalAmount,
  paid_amount: s.paidAmount,
  remaining_amount: s.remainingAmount,
  payment_method: s.paymentMethod,
  payment_status: s.paymentStatus,
  cashier_name: s.cashierName,
  notes: s.notes || null,
  prescription: s.prescription || null,
  shift_id: s.shiftId || null,
  change_given: s.changeGiven || 0,
  ...rowMeta(s),
});
const rowToSale = (s: any): SaleInvoice => ({
  id: s.id,
  invoiceNumber: s.invoice_number,
  date: s.date,
  entityId: s.entity_id || undefined,
  entityName: s.entity_name || 'زبون نقدي',
  items: s.items || [],
  totalAmount: num(s.total_amount),
  discount: num(s.discount),
  tax: num(s.tax),
  finalAmount: num(s.final_amount),
  paidAmount: num(s.paid_amount),
  remainingAmount: num(s.remaining_amount),
  paymentMethod: s.payment_method || 'cash',
  paymentStatus: s.payment_status || 'paid',
  cashierName: s.cashier_name || 'الكاشير',
  notes: s.notes || '',
  prescription: s.prescription || undefined,
  shiftId: s.shift_id || undefined,
  changeGiven: num(s.change_given),
  ...metaOf(s),
});

const transactionToRow = (t: FinancialTransaction, ownerId: string) => ({
  owner_id: ownerId,
  id: t.id,
  entity_id: t.entityId || null,
  entity_name: t.entityName || null,
  date: t.date,
  amount: t.amount,
  type: t.type,
  direction: t.direction,
  balance_after: t.balanceAfter,
  reference_number: t.referenceNumber || null,
  note: t.note || null,
  recorded_by: t.recordedBy || null,
  ...rowMeta(t),
});
const rowToTransaction = (t: any): FinancialTransaction => ({
  id: t.id,
  entityId: t.entity_id || '',
  entityName: t.entity_name || '',
  date: t.date,
  amount: num(t.amount),
  type: t.type,
  direction: t.direction,
  balanceAfter: num(t.balance_after),
  referenceNumber: t.reference_number || '',
  note: t.note || '',
  recordedBy: t.recorded_by || '',
  ...metaOf(t),
});

const expenseToRow = (ex: Expense, ownerId: string) => ({
  owner_id: ownerId,
  id: ex.id,
  title: ex.title,
  category: ex.category,
  amount: ex.amount,
  date: ex.date,
  notes: ex.notes || null,
  recorded_by: ex.recordedBy || null,
  ...rowMeta(ex),
});
const rowToExpense = (ex: any): Expense => ({
  id: ex.id,
  title: ex.title,
  category: ex.category,
  amount: num(ex.amount),
  date: ex.date,
  notes: ex.notes || '',
  recordedBy: ex.recorded_by || '',
  ...metaOf(ex),
});

const purchaseToRow = (p: PurchaseInvoice, ownerId: string) => ({
  owner_id: ownerId,
  id: p.id,
  number: p.number,
  supplier_id: p.supplierId || null,
  supplier_name: p.supplierName || null,
  supplier_invoice_number: p.supplierInvoiceNumber || null,
  date: p.date,
  due_date: p.dueDate || null,
  lines: p.lines || [],
  subtotal: p.subtotal,
  discount_percent: p.discountPercent,
  discount_amount: p.discountAmount,
  total: p.total,
  paid_amount: p.paidAmount,
  remaining_amount: p.remainingAmount,
  recorded_by: p.recordedBy || null,
  notes: p.notes || null,
  ...rowMeta(p),
});
const rowToPurchase = (p: any): PurchaseInvoice => ({
  id: p.id,
  number: p.number,
  supplierId: p.supplier_id || '',
  supplierName: p.supplier_name || '',
  supplierInvoiceNumber: p.supplier_invoice_number || undefined,
  date: p.date,
  dueDate: p.due_date || undefined,
  lines: Array.isArray(p.lines) ? p.lines : [],
  subtotal: num(p.subtotal),
  discountPercent: num(p.discount_percent),
  discountAmount: num(p.discount_amount),
  total: num(p.total),
  paidAmount: num(p.paid_amount),
  remainingAmount: num(p.remaining_amount),
  recordedBy: p.recorded_by || '',
  notes: p.notes || '',
  ...metaOf(p),
});

const movementToRow = (m: StockMovement, ownerId: string) => ({
  owner_id: ownerId,
  id: m.id,
  date: m.date,
  medicine_id: m.medicineId || null,
  medicine_name: m.medicineName || null,
  type: m.type,
  packs_delta: m.packsDelta,
  units_delta: m.unitsDelta || 0,
  batch_number: m.batchNumber || null,
  reference: m.reference || null,
  note: m.note || null,
  recorded_by: m.recordedBy || null,
  ...rowMeta(m),
});
const rowToMovement = (m: any): StockMovement => ({
  id: m.id,
  date: m.date,
  medicineId: m.medicine_id || '',
  medicineName: m.medicine_name || '',
  type: m.type,
  packsDelta: m.packs_delta || 0,
  unitsDelta: m.units_delta || 0,
  batchNumber: m.batch_number || undefined,
  reference: m.reference || undefined,
  note: m.note || undefined,
  recordedBy: m.recorded_by || '',
  ...metaOf(m),
});

const shiftToRow = (s: Shift, ownerId: string) => ({
  owner_id: ownerId,
  id: s.id,
  cashier_name: s.cashierName || null,
  opened_at: s.openedAt,
  opening_cash: s.openingCash,
  closed_at: s.closedAt || null,
  counted_cash: s.countedCash ?? null,
  expected_cash: s.expectedCash ?? null,
  difference: s.difference ?? null,
  notes: s.notes || null,
  ...rowMeta(s),
});
const rowToShift = (s: any): Shift => ({
  id: s.id,
  cashierName: s.cashier_name || '',
  openedAt: s.opened_at,
  openingCash: num(s.opening_cash),
  closedAt: s.closed_at || undefined,
  countedCash: s.counted_cash != null ? num(s.counted_cash) : undefined,
  expectedCash: s.expected_cash != null ? num(s.expected_cash) : undefined,
  difference: s.difference != null ? num(s.difference) : undefined,
  notes: s.notes || undefined,
  ...metaOf(s),
});

const auditToRow = (a: AuditEntry, ownerId: string) => ({
  owner_id: ownerId,
  id: a.id,
  date: a.date,
  actor: a.actor || null,
  action: a.action,
  detail: a.detail || null,
  ...rowMeta(a),
});
const rowToAudit = (a: any): AuditEntry => ({
  id: a.id,
  date: a.date,
  actor: a.actor || '',
  action: a.action,
  detail: a.detail || '',
  ...metaOf(a),
});

/** إعدادات عامة فقط: أسرار الجهاز والترخيص المحلي لا تُرفع أبداً */
const settingsToRow = (settings: AppSettings, ownerId: string) => ({
  owner_id: ownerId,
  id: 'main_config',
  pharmacy_name: settings.pharmacyName || '',
  owner_name: settings.ownerName || null,
  phone: settings.phone || null,
  address: settings.address || null,
  currency: settings.currency || '₪',
  tax_rate: settings.taxRate || 0,
  settings_json: sanitizeSettingsForSync(settings),
  updated_at: settings.updatedAt || new Date().toISOString(),
  version: settings.version || 1,
});


const inMemorySupabaseConfig: Record<string, string> = {};

function safeGetStorage(key: string): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch (e) {
    console.warn('localStorage read failed (Safari private mode):', e);
  }
  return inMemorySupabaseConfig[key] || null;
}

function safeSetStorage(key: string, value: string): void {
  inMemorySupabaseConfig[key] = value;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch (e) {
    console.warn('localStorage write failed (Safari private mode):', e);
  }
}

function getSupabaseKey(instanceId?: string): string {
  const active = instanceId || safeGetStorage('pharma_active_instance_id_v1') || 'default';
  if (active === 'default') return SUPABASE_CONFIG_KEY;
  return `${SUPABASE_CONFIG_KEY}_inst_${active}`;
}

export class SupabaseService {
  private static clients = new Map<string, { fingerprint: string; client: SupabaseClient }>();
  /** قفل واحد: يدوية + دورية لا تعملان معاً */
  private static syncLock = new SyncLock();
  /** يزيد عند تبديل صيدلية/مشروع/حساب فيُلغي أي مزامنة جارية بأمان */
  private static contextGeneration = 0;

  static get isSyncing(): boolean {
    return this.syncLock.busy;
  }

  /** يُستدعى عند تبديل الصيدلية النشطة: مزامنة جارية تتوقف قبل التلوث */
  static notifyContextChanged(): void {
    this.contextGeneration++;
  }

  static getConfig(instanceId?: string): SupabaseConfig {
    const targetId = instanceId || safeGetStorage('pharma_active_instance_id_v1') || 'default';
    const key = getSupabaseKey(targetId);
    const raw = safeGetStorage(key);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed.url) return parsed;
      } catch {}
    }

    // Fallback: check if the pharmacy instance already has supabaseConfig
    try {
      const inst = InstanceService.getInstanceById(targetId);
      if (inst?.supabaseConfig?.url && inst?.supabaseConfig?.anonKey) {
        const check = validateSupabaseConfig(inst.supabaseConfig.url, inst.supabaseConfig.anonKey);
        if (check.ok) {
          return {
            url: inst.supabaseConfig.url,
            anonKey: inst.supabaseConfig.anonKey,
            isConnected: true,
          };
        }
      }
    } catch {}

    // Fallback 2: check if environment variables are provided (e.g. Standalone Vercel deployment per pharmacy)
    try {
      const envUrl = (import.meta as any).env?.VITE_SUPABASE_URL;
      const envKey = (import.meta as any).env?.VITE_SUPABASE_ANON_KEY;
      if (envUrl && envKey && validateSupabaseConfig(String(envUrl), String(envKey)).ok) {
        return {
          url: String(envUrl).trim(),
          anonKey: String(envKey).trim(),
          isConnected: true,
        };
      }
    } catch {}

    return { url: '', anonKey: '', isConnected: false };
  }

  /**
   * حفظ إعداد Supabase لصيدلية محددة. يرفض service_role وأي رابط
   * غير https لمشروع supabase.co (لا يُحفظ أصلاً). تبديل المشروع/
   * المفتاح عن إعداد مربوط يُبقي الربط القديم فيوقف المزامنة حتى
   * تأكيد إعادة ربط صريح (allowRebind) من الواجهة بعد تحذير.
   * يعيد رسالة خطأ أو null عند النجاح.
   */
  static saveConfig(
    config: SupabaseConfig,
    instanceId?: string,
    opts?: { allowRebind?: boolean }
  ): string | null {
    const targetId = instanceId || safeGetStorage('pharma_active_instance_id_v1') || 'default';
    const key = getSupabaseKey(targetId);
    const { cleanedUrl } = cleanAndValidateSupabaseUrl(config.url);
    const url = cleanedUrl || config.url.trim();
    const anonKey = config.anonKey.trim();
    if (url || anonKey) {
      const check = validateSupabaseConfig(url, anonKey);
      if (!check.ok) return check.error || 'إعداد Supabase غير صالح.';
    }
    const previous = this.getConfig(targetId);
    const switched =
      !!previous.url && !!url &&
      configFingerprint(previous.url, previous.anonKey) !== configFingerprint(url, anonKey);
    const sanitized: SupabaseConfig = {
      ...config,
      url,
      anonKey,
      boundProjectRef: opts?.allowRebind
        ? projectRefFromUrl(url) || undefined
        : config.boundProjectRef ?? previous.boundProjectRef,
      boundOwnerId: opts?.allowRebind ? undefined : config.boundOwnerId ?? previous.boundOwnerId,
    };
    safeSetStorage(key, JSON.stringify(sanitized));
    try {
      InstanceService.updateInstanceSupabase(
        targetId,
        sanitized.url && sanitized.anonKey
          ? { url: sanitized.url, anonKey: sanitized.anonKey }
          : undefined
      );
      // updateInstanceSupabase قد يعيد كتابة مفتاح الإعداد: أعد حفظ الكامل بعده
      safeSetStorage(key, JSON.stringify(sanitized));
    } catch (e) {
      console.warn('Could not sync instance supabase config:', e);
    }
    this.clients.delete(targetId);
    if (switched) this.contextGeneration++;
    return null;
  }

  /** فك ربط صيدلية بمشروعها/حسابها بعد تأكيد صريح من المستخدم */
  static clearBinding(instanceId?: string): void {
    const targetId = instanceId || safeGetStorage('pharma_active_instance_id_v1') || 'default';
    const cfg = this.getConfig(targetId);
    const { boundProjectRef: _p, boundOwnerId: _o, ...rest } = cfg;
    safeSetStorage(getSupabaseKey(targetId), JSON.stringify(rest));
    this.contextGeneration++;
  }

  static getClient(instanceId?: string): SupabaseClient | null {
    const active = instanceId || safeGetStorage('pharma_active_instance_id_v1') || 'default';
    const cfg = this.getConfig(active);
    if (!cfg.url || !cfg.anonKey) return null;
    const { cleanedUrl } = cleanAndValidateSupabaseUrl(cfg.url);
    const url = cleanedUrl || cfg.url.trim();
    // لا عميل أبداً بمفتاح service_role أو رابط غير صالح، حتى لو
    // وُجد في تخزين قديم أو متغيرات بيئة.
    if (!validateSupabaseConfig(url, cfg.anonKey).ok) return null;
    const fingerprint = configFingerprint(url, cfg.anonKey);
    const cached = this.clients.get(active);
    if (cached && cached.fingerprint === fingerprint) return cached.client;
    try {
      const client = createClient(url, cfg.anonKey.trim());
      this.clients.set(active, { fingerprint, client });
      return client;
    } catch (e) {
      console.error('Failed to create Supabase client:', e);
      return null;
    }
  }

  // Test connection to Supabase with comprehensive error diagnosis
  static async testConnection(
    rawUrl: string,
    rawAnonKey: string
  ): Promise<{ success: boolean; message: string; correctedUrl?: string; fixReason?: string }> {
    try {
      const urlToTest = rawUrl?.trim() || '';
      const keyToTest = rawAnonKey?.trim() || '';

      if (!urlToTest) {
        return { success: false, message: 'يرجى إدخال رابط المشروع (Project URL).' };
      }
      if (!keyToTest) {
        return { success: false, message: 'يرجى إدخال المفتاح العام (anon public key).' };
      }

      // Sanitize URL then validate strictly (https + project + anon only)
      const { cleanedUrl, isFixed, fixReason } = cleanAndValidateSupabaseUrl(urlToTest);
      const check = validateSupabaseConfig(cleanedUrl, keyToTest);
      if (!check.ok) {
        return { success: false, message: check.error || 'إعداد Supabase غير صالح.' };
      }

      const testClient = createClient(cleanedUrl, keyToTest);
      // Try querying entities table to verify connection & table readiness
      const { error } = await testClient.from('entities').select('id').limit(1);

      if (error) {
        const errorMsgLower = (error.message || '').toLowerCase();

        // 1. Tables do not exist yet (Code 42P01 or PostgREST relation not found)
        if (
          errorMsgLower.includes('relation') ||
          errorMsgLower.includes('does not exist') ||
          error.code === '42P01' ||
          error.code === 'PGRST204'
        ) {
          return {
            success: true,
            correctedUrl: isFixed ? cleanedUrl : undefined,
            fixReason: isFixed ? fixReason : undefined,
            message:
              '✅ الاتصال بسيرفر Supabase نجح 100%! ولكن لم يتم إنشاء الجداول بعد. يرجى التوجه لتبويب (كود إنشاء الجداول) ونسخه وتشغيله في الـ SQL Editor بـ Supabase.',
          };
        }

        // 2. Invalid path error (the specific error user reported)
        if (errorMsgLower.includes('invalid path')) {
          return {
            success: false,
            message:
              '❌ خطأ في مسار الرابط (Invalid path): يبدو أنك نسخت رابط لوحة التحكم (dashboard) أو أضفت مساراً إضافياً. الرابط المطلوب تجده في: Project Settings ⚙️ -> API -> Project URL (شكله: https://xxxx.supabase.co).',
          };
        }

        // 3. Invalid API key / JWT / Unauthorized
        if (
          error.code === 'PGRST301' ||
          errorMsgLower.includes('jwt') ||
          errorMsgLower.includes('apikey') ||
          errorMsgLower.includes('unauthorized') ||
          errorMsgLower.includes('invalid api key')
        ) {
          return {
            success: false,
            message:
              '❌ مفتاح Anon Key غير صالح أو منتهي. تأكد من نسخ المفتاح المسمى "anon public" بالكامل من Project Settings -> API.',
          };
        }

        return {
          success: false,
          message: `تنبيه: ${error.message}`,
        };
      }

      return {
        success: true,
        correctedUrl: isFixed ? cleanedUrl : undefined,
        fixReason: isFixed ? fixReason : undefined,
        message: '🎉 تم الاتصال بسيرفر Supabase بنجاح! الجداول موجودة وجاهزة للمزامنة.',
      };
    } catch (e: any) {
      return {
        success: false,
        message: `فشل الاتصال: ${e.message || 'تأكد من صحة الرابط والمفتاح والاتصال بالإنترنت'}`,
      };
    }
  }

  /** معرّف المستخدم المسجَّل دخوله في Supabase (null إن لم يسجّل الدخول) */
  static async getOwnerId(instanceId?: string): Promise<string | null> {
    const client = this.getClient(instanceId);
    if (!client) return null;
    try {
      const { data } = await client.auth.getSession();
      return data.session?.user?.id || null;
    } catch {
      return null;
    }
  }

  static async getSessionEmail(instanceId?: string): Promise<string | null> {
    const client = this.getClient(instanceId);
    if (!client) return null;
    try {
      const { data } = await client.auth.getSession();
      return data.session?.user?.email || null;
    } catch {
      return null;
    }
  }

  /**
   * مزامنة كاملة متعددة الأجهزة (دمج على مستوى السجل) بقفل واحد:
   * اليدوية والدورية لا تعملان معاً، وطلب لنفس الصيدلية ينضم للجارية.
   * السياق (صيدلية + مشروع + حساب) يُلتقط عند البدء ويُتحقق منه عند
   * كل مرحلة؛ تبديل أيٍّ منها أثناء المزامنة يلغيها بأمان قبل أن
   * تلوّث صيدلية/حساباً آخر. السجلات الواردة تحتفظ بطوابعها
   * الأصلية، والرفع مشروط بطابع المجلب، والتعارض مع كتابة متزامنة
   * يعيد الجلب والدمج حتى 3 محاولات. تعديلات أثناء الجلب (بيع مثلاً)
   * تُدمج من التخزين الحالي قبل الحفظ فلا تُمحى.
   * حدود لا يمكن تجاوزها بلا دالة خادمية ذرّية (RPC): بيعان دون
   * إنترنت تجاوزا المخزون معاً يُكتشفان بعد الدمج ولا يُمنعان قبله،
   * وتعارض السجل نفسه يُحسم بساعة الجهاز المعدِّل.
   */
  static async syncNow(localSnapshot?: Partial<SyncSnapshot>): Promise<SyncResult> {
    const instanceId = safeGetStorage('pharma_active_instance_id_v1') || 'default';
    const cfg = this.getConfig(instanceId);
    const lockKey = `${instanceId}:${configFingerprint(cfg.url, cfg.anonKey)}`;
    return this.syncLock.run(
      lockKey,
      () => this.syncNowLocked(instanceId, localSnapshot),
      () => ({
        success: false,
        instanceId,
        message: 'توجد مزامنة جارية لصيدلية/مشروع آخر. انتظر انتهاءها ثم أعد المحاولة.',
      })
    );
  }

  private static async syncNowLocked(
    instanceId: string,
    localSnapshot?: Partial<SyncSnapshot>
  ): Promise<SyncResult> {
    const generation = this.contextGeneration;
    const cfg = this.getConfig(instanceId);
    const check = validateSupabaseConfig(cfg.url, cfg.anonKey);
    if (!check.ok || !check.projectRef) {
      return {
        success: false,
        instanceId,
        message: check.error || 'يرجى إدخال رابط ومفتاح Supabase أولاً.',
      };
    }
    const client = this.getClient(instanceId);
    if (!client) {
      return { success: false, instanceId, message: 'يرجى إدخال رابط ومفتاح Supabase أولاً.' };
    }
    const ownerId = await this.getOwnerId(instanceId);
    if (!ownerId) {
      return {
        success: false,
        instanceId,
        message: 'سجّل الدخول بحساب Supabase أولاً (من نافذة الربط السحابي) ثم أعد المحاولة.',
      };
    }
    const binding = evaluateSyncBinding(cfg, check.projectRef, ownerId);
    if (!binding.ok) {
      return { success: false, instanceId, message: binding.error || 'ربط المزامنة غير متطابق.' };
    }
    const fingerprint = configFingerprint(cfg.url, cfg.anonKey);
    const contextIntact = async (): Promise<boolean> => {
      if (generation !== this.contextGeneration) return false;
      if ((safeGetStorage('pharma_active_instance_id_v1') || 'default') !== instanceId) return false;
      const nowCfg = this.getConfig(instanceId);
      if (configFingerprint(nowCfg.url, nowCfg.anonKey) !== fingerprint) return false;
      return (await this.getOwnerId(instanceId)) === ownerId;
    };
    const aborted = (): SyncResult => ({
      success: false,
      instanceId,
      message:
        'أُلغيت المزامنة بأمان لأن الصيدلية أو مشروع/حساب Supabase تبدّل أثناءها. لم تُكتب بيانات صيدلية في أخرى؛ أعد المزامنة للصيدلية الحالية.',
    });

    const readLocal = (): SyncSnapshot => ({
      entities: AppStorage.getEntities(instanceId),
      medicines: AppStorage.getMedicines(instanceId),
      sales: AppStorage.getSales(instanceId),
      transactions: AppStorage.getTransactions(instanceId),
      expenses: AppStorage.getExpenses(instanceId),
      purchases: AppStorage.getPurchases(instanceId),
      movements: AppStorage.getMovements(instanceId),
      shifts: AppStorage.getShifts(instanceId),
      audit: AppStorage.getAudit(instanceId),
      settings: AppStorage.getSettings(instanceId),
      tombstones: AppStorage.getTombstones(instanceId),
    });

    // لقطة الواجهة تُدمج مع التخزين ولا تستبدله ولا تُعاد ختمها:
    // تعديل حقيقي حُفظ وخُتم عند حدوثه، ونسخة واجهة قديمة لا تمحو
    // الأحدث في التخزين ولا تحيي محذوفاً له شاهد.
    if (localSnapshot) {
      const stored = readLocal();
      const mergedSnapshot = this.mergeSnapshots(stored, { ...stored, ...localSnapshot });
      this.saveSnapshotLocal(mergedSnapshot.data, instanceId);
    }

    try {
      let lastResult: SyncResult | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (!(await contextIntact())) return aborted();
        const local = readLocal();
        const [entRows, medRows, salesRows, txRows, expRows, purRows, movRows, shiftRows, auditRows, tombRows, settingsRows] =
          await Promise.all([
            fetchAllRows(client, 'entities', ownerId),
            fetchAllRows(client, 'medicines', ownerId),
            fetchAllRows(client, 'sales', ownerId),
            fetchAllRows(client, 'financial_transactions', ownerId),
            fetchAllRows(client, 'expenses', ownerId),
            fetchAllRows(client, 'purchase_invoices', ownerId),
            fetchAllRows(client, 'stock_movements', ownerId),
            fetchAllRows(client, 'shifts', ownerId),
            fetchAllRows(client, 'audit_log', ownerId),
            fetchAllRows(client, 'sync_tombstones', ownerId),
            fetchAllRows(client, 'pharmacy_settings', ownerId),
          ]);
        if (!(await contextIntact())) return aborted();

        const remote: SyncSnapshot = {
          entities: entRows.map(rowToEntity),
          medicines: normalizeMedicines(medRows.map(rowToMedicine)),
          sales: salesRows.map(rowToSale),
          transactions: txRows.map(rowToTransaction),
          expenses: expRows.map(rowToExpense),
          purchases: purRows.map(rowToPurchase),
          movements: movRows.map(rowToMovement),
          shifts: shiftRows.map(rowToShift),
          audit: auditRows.map(rowToAudit),
          settings: mergeSettings(local.settings, settingsRows[0]?.settings_json),
          tombstones: tombRows.map((r: any) => ({
            collection: r.collection,
            recordId: r.record_id,
            deletedAt: r.deleted_at,
            version: r.version ?? 1,
          })),
        };
        const remoteSettingsPublic = settingsRows[0]?.settings_json as
          | Record<string, unknown>
          | undefined;

        let { data: merged, stats } = this.mergeSnapshots(local, remote);
        // تعديلات حدثت أثناء الجلب: ادمج التخزين الحالي الآن فوق
        // النتيجة قبل أي حفظ، فلا يمحو الحفظ بيعاً/حذفاً متزامناً.
        const currentLocal = readLocal();
        if (JSON.stringify(currentLocal) !== JSON.stringify(local)) {
          const remerged = this.mergeSnapshots(merged, currentLocal);
          merged = remerged.data;
          stats = remerged.stats;
        }
        // اتساق عبر المجموعات: أرصدة من الدفتر وكمية من الحركات
        merged = {
          ...merged,
          entities: reconcileEntityBalances(
            local.entities, remote.entities, merged.entities,
            local.transactions, remote.transactions, merged.transactions
          ),
        };
        const stock = reconcileMedicineStock(
          local.medicines, remote.medicines, merged.medicines,
          local.movements, remote.movements, merged.movements, merged.purchases
        );
        merged = { ...merged, medicines: normalizeMedicines(stock.medicines) };

        if (!(await contextIntact())) return aborted();
        this.saveSnapshotLocal(merged, instanceId);
        if (!(await contextIntact())) return { ...aborted(), data: merged, stats };

        const failures: SyncFailure[] = [];
        let conflicts = 0;
        const push = async <T extends SyncRecord>(
          table: string,
          fetched: T[],
          records: T[],
          toRow: (record: T, ownerId: string) => Record<string, unknown>,
          appendOnly = false
        ) => {
          const outcome = await pushConditional(client, table, ownerId, fetched, records, toRow, appendOnly);
          failures.push(...outcome.failures);
          conflicts += outcome.conflicts;
        };
        await push('entities', remote.entities, merged.entities, entityToRow);
        await push('medicines', remote.medicines, merged.medicines, medicineToRow);
        await push('sales', remote.sales, merged.sales, saleToRow);
        await push('financial_transactions', remote.transactions, merged.transactions, transactionToRow);
        await push('expenses', remote.expenses, merged.expenses, expenseToRow);
        await push('purchase_invoices', remote.purchases, merged.purchases, purchaseToRow);
        await push('stock_movements', remote.movements, merged.movements, movementToRow, true);
        await push('shifts', remote.shifts, merged.shifts, shiftToRow);
        await push('audit_log', remote.audit, merged.audit, auditToRow, true);

        // الإعدادات العامة فقط، مشروطة بطابع المجلب كغيرها
        const settingsRecord = {
          id: 'main_config',
          ...(sanitizeSettingsForSync(merged.settings) as Record<string, unknown>),
          updatedAt: merged.settings.updatedAt,
          version: merged.settings.version || 1,
        } as unknown as SyncRecord & Record<string, unknown>;
        const fetchedSettings = remoteSettingsPublic
          ? [{
              id: 'main_config',
              ...remoteSettingsPublic,
              updatedAt: settingsRows[0]?.updated_at || remoteSettingsPublic.updatedAt,
              version: settingsRows[0]?.version || remoteSettingsPublic.version || 1,
            } as unknown as SyncRecord & Record<string, unknown>]
          : [];
        const settingsOutcome = await pushConditional(
          client, 'pharmacy_settings', ownerId, fetchedSettings, [settingsRecord],
          () => settingsToRow(merged.settings, ownerId)
        );
        failures.push(...settingsOutcome.failures);
        conflicts += settingsOutcome.conflicts;

        const tombOutcome = await pushTombstonesConditional(
          client, ownerId, remote.tombstones, merged.tombstones
        );
        failures.push(...tombOutcome.failures);
        conflicts += tombOutcome.conflicts;

        if (!(await contextIntact())) return { ...aborted(), data: merged, stats };

        // حذف صفوف غطّاها شاهد، مشروطاً بأن الصف المجلب لم يُعدَّل
        // بعده؛ وإزالة شواهد ألغاها تعديل أحدث، مشروطة بطابع المجلب.
        const fetchedByCollection: Partial<Record<SyncCollectionName, SyncRecord[]>> = {
          entities: remote.entities,
          medicines: remote.medicines,
          sales: remote.sales,
          transactions: remote.transactions,
          expenses: remote.expenses,
          purchases: remote.purchases,
          shifts: remote.shifts,
        };
        const tableOf: Partial<Record<SyncCollectionName, string>> = {
          entities: 'entities',
          medicines: 'medicines',
          sales: 'sales',
          transactions: 'financial_transactions',
          expenses: 'expenses',
          purchases: 'purchase_invoices',
          shifts: 'shifts',
        };
        for (const tomb of merged.tombstones) {
          const table = tableOf[tomb.collection];
          if (!table) continue;
          const fetched = (fetchedByCollection[tomb.collection] || []).find(
            (r) => r.id === tomb.recordId
          );
          if (!shouldDeleteServerRecord(tomb, fetched)) continue;
          let query = client
            .from(table)
            .delete()
            .eq('owner_id', ownerId)
            .eq('id', tomb.recordId)
            .eq('version', fetched!.version || 1);
          query = fetched!.updatedAt
            ? query.eq('updated_at', fetched!.updatedAt)
            : query.is('updated_at', null);
          const { data, error } = await query.select('id');
          if (error) failures.push({ table, id: tomb.recordId, message: error.message });
          else if (!data || data.length === 0) conflicts++;
        }
        const survivingKeys = new Set(merged.tombstones.map((t) => `${t.collection}:${t.recordId}`));
        for (const tomb of remote.tombstones) {
          if (survivingKeys.has(`${tomb.collection}:${tomb.recordId}`)) continue;
          const { data, error } = await client
            .from('sync_tombstones')
            .delete()
            .eq('owner_id', ownerId)
            .eq('collection', tomb.collection)
            .eq('record_id', tomb.recordId)
            .eq('deleted_at', tomb.deletedAt)
            .select('record_id');
          if (error) failures.push({ table: 'sync_tombstones', message: error.message });
          else if (!data || data.length === 0) conflicts++;
        }

        const conflictCount = Object.values(stats).reduce((sum, st) => sum + st.conflicts, 0);
        const deleted = Object.values(stats).reduce((sum, st) => sum + st.deleted, 0);
        const missingTable = failures.some((f) =>
          /relation|does not exist|schema cache|Could not find the table/i.test(f.message)
        );
        lastResult = {
          success: failures.length === 0 && conflicts === 0,
          data: merged,
          stats,
          failures,
          instanceId,
          inconsistencies: stock.inconsistencies,
          isRlsError: failures.some((f) => /row-level security|policy/i.test(f.message)),
          message:
            failures.length === 0 && conflicts === 0
              ? `اكتملت المزامنة الكاملة بين الأجهزة.${conflictCount ? ` حُسم ${conflictCount} تعارض بالأحدث لكل سجل.` : ''}${deleted ? ` طُبّق حذف ${deleted} سجل من جهاز آخر.` : ''}${stock.inconsistencies ? ` تنبيه: ${stock.inconsistencies} صنف تجاوز بيعه المخزون بعد الدمج؛ راجع حركات المخزون.` : ''}`
              : missingTable
                ? 'بعض جداول المزامنة غير موجودة بعد في Supabase. شغّل سكربت المخطط الآمن (الإصدار 3) من تبويب كود إنشاء الجداول ثم أعد المزامنة. بياناتك المحلية محفوظة ولم تُفقد.'
                : conflicts > 0 && failures.length === 0
                  ? 'تغيّرت بيانات على الخادم أثناء المزامنة فأُعيد الجلب والدمج؛ أعد المزامنة لإتمام الباقي. لم تُكتب نسخة أقدم فوق الأحدث.'
                  : `اكتمل الدمج محلياً لكن تعذّر رفع ${failures.length} سجل/عملية (أولها: ${failures[0].table}: ${failures[0].message}). أعد المزامنة عند عودة الاتصال.`,
        };
        if (conflicts === 0 || attempt === 3) {
          if (failures.length === 0 && conflicts === 0 && (await contextIntact())) {
            const nowCfg = this.getConfig(instanceId);
            this.saveConfig(
              {
                ...nowCfg,
                isConnected: true,
                lastSyncedAt: new Date().toISOString(),
                boundProjectRef: check.projectRef,
                boundOwnerId: ownerId,
              },
              instanceId
            );
          }
          return lastResult;
        }
        // تعارض كتابة متزامنة: إعادة جلب ودمج ومحاولة (محدودة بـ 3)
      }
      return lastResult || { success: false, instanceId, message: 'تعذّرت المزامنة.' };
    } catch (e: any) {
      const errorMsg = e?.message || 'حدث خطأ أثناء المزامنة.';
      const isRls = /row-level security|policy/i.test(errorMsg);
      const missingTable = /relation|does not exist|schema cache|Could not find the table/i.test(errorMsg);
      return {
        success: false,
        instanceId,
        isRlsError: isRls,
        message: missingTable
          ? 'جداول المزامنة غير موجودة بعد في Supabase. شغّل سكربت المخطط الآمن (الإصدار 3) من تبويب كود إنشاء الجداول ثم أعد المحاولة. بياناتك المحلية لم تتغير.'
          : isRls
            ? 'سياسات الأمان (RLS) في Supabase تمنع المزامنة. تأكد من تسجيل الدخول وشغّل سكربت المخطط الآمن (الإصدار 3). بياناتك المحلية لم تتغير.'
            : errorMsg,
      };
    }
  }

  /** دمج لقطتين على مستوى السجل مع الشواهد، بلا إعادة ختم أي وارد */
  private static mergeSnapshots(
    local: SyncSnapshot,
    remote: SyncSnapshot
  ): { data: SyncSnapshot; stats: Record<string, MergeStats> } {
    const stats: Record<string, MergeStats> = {};
    let tombstones = mergeTombstones(local.tombstones, remote.tombstones);
    const mergeCollection = <T extends SyncRecord>(
      collection: SyncCollectionName,
      localList: T[],
      remoteList: T[],
      appendOnly = false
    ): T[] => {
      if (appendOnly) {
        const { merged, stats: st } = mergeRecords(localList, remoteList);
        stats[collection] = st;
        return merged;
      }
      const res = mergeWithTombstones(collection, localList, remoteList, tombstones, []);
      tombstones = res.tombstones;
      stats[collection] = res.stats;
      return res.visible;
    };
    const data: SyncSnapshot = {
      entities: mergeCollection('entities', local.entities, remote.entities),
      medicines: mergeCollection('medicines', local.medicines, normalizeMedicines(remote.medicines)),
      sales: mergeCollection('sales', local.sales, remote.sales),
      transactions: mergeCollection('transactions', local.transactions, remote.transactions),
      expenses: mergeCollection('expenses', local.expenses, remote.expenses),
      purchases: mergeCollection('purchases', local.purchases, remote.purchases),
      movements: mergeCollection('movements', local.movements, remote.movements, true),
      shifts: mergeCollection('shifts', local.shifts, remote.shifts),
      audit: mergeCollection('audit', local.audit, remote.audit, true),
      settings: mergeSettings(local.settings, sanitizeSettingsForSync(remote.settings)),
      tombstones,
    };
    return { data, stats };
  }

  /** حفظ نتيجة دمج محلياً بطوابعها الأصلية لصيدلية محددة حصراً */
  private static saveSnapshotLocal(snapshot: SyncSnapshot, instanceId: string): void {
    const opts = { trackDeletions: false, preserveStamps: true };
    AppStorage.saveEntities(snapshot.entities, instanceId, opts);
    AppStorage.saveMedicines(snapshot.medicines, instanceId, opts);
    AppStorage.saveSales(snapshot.sales, instanceId, opts);
    AppStorage.saveTransactions(snapshot.transactions, instanceId, opts);
    AppStorage.saveExpenses(snapshot.expenses, instanceId, opts);
    AppStorage.savePurchases(snapshot.purchases, instanceId, opts);
    AppStorage.saveMovements(snapshot.movements, instanceId, opts);
    AppStorage.saveShifts(snapshot.shifts, instanceId, opts);
    AppStorage.saveAudit(snapshot.audit, instanceId, opts);
    AppStorage.saveSettings(snapshot.settings, instanceId, { preserveStamps: true });
    AppStorage.saveTombstones(snapshot.tombstones, instanceId);
  }

  /**
   * توافق مع الاستدعاءات القديمة: «الرفع» صار مزامنة دمج كاملة
   * (لا يستبدل بيانات جهاز آخر)، ويشمل المشتريات والحركات والورديات
   * والتدقيق من التخزين المحلي إن لم تُمرَّر.
   */
  static async pushAllDataToSupabase(
    entities: Entity[],
    medicines: Medicine[],
    sales: SaleInvoice[],
    transactions: FinancialTransaction[],
    expenses: Expense[],
    settings: AppSettings,
    extra?: Partial<Pick<SyncSnapshot, 'purchases' | 'movements' | 'shifts' | 'audit' | 'tombstones'>>
  ): Promise<SyncResult> {
    return this.syncNow({ entities, medicines, sales, transactions, expenses, settings, ...extra });
  }

  /**
   * توافق مع الاستدعاءات القديمة: «السحب» صار مزامنة دمج كاملة
   * تعيد البيانات المدمجة (محلي + سحابي) لا نسخة السحابة وحدها،
   * فلا يضيع عمل الجهاز الحالي دون إنترنت.
   */
  static async pullAllDataFromSupabase(): Promise<SyncResult> {
    return this.syncNow();
  }

  /**
   * دور المستخدم على الخادم من جدول pharmacy_members.
   * عضوية صريحة فقط: لا عضوية = لا صلاحية (null) أبداً admin، فحساب
   * غريب لا يرث الإدارة لمجرد غياب صفّه. مالك الصيدلية يحتاج صف
   * عضوية admin صريحاً (سكربت SQL يملؤه للمالكين الحاليين، أو يُضاف
   * يدوياً). لا يُؤخذ الدور من user_metadata القابل للتعديل ذاتياً.
   */
  static async getServerRole(): Promise<'pharmacist' | 'accountant' | 'admin' | null> {
    const client = this.getClient();
    if (!client) return null;
    const uid = await this.getOwnerId();
    if (!uid) return null;
    try {
      const { data, error } = await client
        .from('pharmacy_members')
        .select('owner_id, user_id, role')
        .eq('user_id', uid);
      if (error) return null; // الجدول غير مهيأ بعد (قبل الإصدار 3)
      return resolveServerRole(data || [], uid);
    } catch {
      return null;
    }
  }

  /**
   * فحص الترخيص الخادمي (قراءة فقط للعميل؛ التفعيل/التجديد من لوحة
   * Supabase أو service_role حصراً). يفضّل دالة farmpro_check_my_license
   * (حالة وحدود وعدّادات أجهزة/مستخدمين)، ويرجع لقراءة licenses مباشرة
   * في المشاريع التي لم تُشغّل المخطط المحدّث بعد. يعيد null إن لم
   * يُهيَّأ ترخيص خادمي، فيبقى الترخيص المحلي مرجع النسخ القائمة.
   */
  static async checkServerLicense(): Promise<ServerLicense | null> {
    const client = this.getClient();
    if (!client) return null;
    const uid = await this.getOwnerId();
    if (!uid) return null;
    try {
      const rpc = await client.rpc('farmpro_check_my_license');
      if (!rpc.error && Array.isArray(rpc.data) && rpc.data.length > 0) {
        return normalizeServerLicense(rpc.data[0]);
      }
      const { data, error } = await client
        .from('licenses')
        .select('owner_id, plan, status, is_active, starts_at, expires_at, max_devices, max_users, grace_days')
        .limit(5);
      if (error || !data || data.length === 0) return null;
      const own = data.find((r: any) => r.owner_id === uid) || data[0];
      return normalizeServerLicense(own);
    } catch {
      return null;
    }
  }

  /**
   * تسجيل هذا الجهاز على اشتراك الصيدلية (الحد يُفرض خادمياً بمشغّل).
   * يعيد registered/exists/limit/unavailable دون كسر العمل عند الفشل.
   */
  static async registerLicenseDevice(
    deviceId: string,
    label?: string
  ): Promise<'registered' | 'exists' | 'limit' | 'unavailable'> {
    const client = this.getClient();
    if (!client || !deviceId) return 'unavailable';
    const uid = await this.getOwnerId();
    if (!uid) return 'unavailable';
    try {
      const lic = await this.checkServerLicense();
      const ownerId = lic?.ownerId || uid;
      const existing = await client
        .from('license_devices')
        .select('device_id')
        .eq('owner_id', ownerId)
        .eq('device_id', deviceId)
        .limit(1);
      if (!existing.error && existing.data && existing.data.length > 0) {
        await client
          .from('license_devices')
          .update({ last_seen_at: new Date().toISOString() })
          .eq('owner_id', ownerId)
          .eq('device_id', deviceId);
        return 'exists';
      }
      const { error } = await client.from('license_devices').insert({
        owner_id: ownerId,
        device_id: deviceId,
        label: label || 'جهاز صيدلية',
      });
      if (error) {
        return /device_limit/.test(error.message || '') ? 'limit' : 'unavailable';
      }
      return 'registered';
    } catch {
      return 'unavailable';
    }
  }


  // SUPABASE REAL AUTHENTICATION & JWT ROLE ENFORCEMENT
  // ========================================================

  /**
   * تسجيل الدخول الحقيقي عبر Supabase Auth
   */
  static async signIn(email: string, pass: string): Promise<{
    success: boolean;
    user?: any;
    role?: 'pharmacist' | 'admin' | 'super_admin';
    error?: string;
  }> {
    const client = this.getClient();
    if (!client) {
      return { success: false, error: 'لم يتم ربط قاعدة بيانات Supabase بعد.' };
    }

    try {
      const { data, error } = await client.auth.signInWithPassword({
        email: email.trim(),
        password: pass,
      });

      if (error) {
        return { success: false, error: error.message };
      }

      // تبديل حساب أثناء مزامنة يلغيها بأمان قبل أي كتابة بالحساب الجديد
      this.contextGeneration++;
      // الدور لا يُؤخذ من user_metadata لأنه قابل للتعديل من المستخدم نفسه. الصلاحيات المحلية تتحكم بها كلمات المرور/الـ PIN.
      return {
        success: true,
        user: data.user,
        role: 'pharmacist',
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'خطأ أثناء تسجيل الدخول عبر Supabase' };
    }
  }

  /**
   * إنشاء مستخدم جديد وتعيين دوره (pharmacist / admin / super_admin) في بيانات Supabase
   */
  static async signUp(
    email: string,
    pass: string,
    role: 'pharmacist' | 'admin' | 'super_admin',
    fullName: string
  ): Promise<{ success: boolean; user?: any; error?: string }> {
    const client = this.getClient();
    if (!client) {
      return { success: false, error: 'قاعدة بيانات Supabase غير متصلة.' };
    }

    try {
      const { data, error } = await client.auth.signUp({
        email: email.trim(),
        password: pass,
        options: {
          data: {
            full_name: fullName,
          },
        },
      });

      if (error) {
        return { success: false, error: error.message };
      }

      return { success: true, user: data.user };
    } catch (err: any) {
      return { success: false, error: err?.message || 'خطأ أثناء إنشاء الحساب في Supabase' };
    }
  }

  /**
   * التحقق من دور المستخدم الحالي من الـ JWT جلسة Supabase
   */
  static async getCurrentUserRole(): Promise<'pharmacist' | 'admin' | 'super_admin' | null> {
    const client = this.getClient();
    if (!client) return null;

    try {
      const { data: { session } } = await client.auth.getSession();
      if (!session || !session.user) return null;
      // الدور من جدول العضوية على الخادم إن هُيّئ، وإلا الأقل صلاحية.
      // لا يُؤخذ أبداً من user_metadata لأنه قابل للتعديل من المستخدم نفسه.
      const serverRole = await this.getServerRole();
      if (!serverRole) return null; // لا عضوية = لا صلاحية خادمية
      return serverRole === 'admin' ? 'admin' : 'pharmacist';
    } catch {
      return null;
    }
  }

  /**
   * تسجيل الخروج وإبطال جلسة الـ JWT
   */
  static async signOut(): Promise<boolean> {
    const client = this.getClient();
    if (!client) return true;
    try {
      this.contextGeneration++;
      await client.auth.signOut();
      return true;
    } catch {
      return false;
    }
  }
}
