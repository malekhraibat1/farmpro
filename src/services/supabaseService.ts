import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  Entity, Medicine, SaleInvoice, FinancialTransaction, Expense, AppSettings,
  PurchaseInvoice, StockMovement, Shift, AuditEntry,
  SyncCollectionName, SyncTombstone,
} from '../types';
import { AppStorage } from './storage';
import {
  mergeRecords, mergeSettings, mergeTombstones, mergeWithTombstones,
  sanitizeSettingsForSync, type MergeStats, type SyncRecord,
} from './syncMerge';
import { InstanceService } from './instanceService';
import { normalizeMedicines } from './inventoryService';

const SUPABASE_CONFIG_KEY = 'pharma_supabase_config_v1';

export interface SupabaseConfig {
  url: string;
  anonKey: string;
  isConnected: boolean;
  lastSyncedAt?: string;
}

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
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  notes TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (owner_id)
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

REVOKE ALL ON TABLE entities, medicines, sales, financial_transactions, expenses,
  pharmacy_settings, purchase_invoices, stock_movements, shifts, audit_log,
  sync_tombstones, pharmacy_members, licenses FROM anon;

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

-- 17. سياسات مالك-فقط: كل مستخدم يرى ويعدّل صفوفه فقط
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

-- 18. فهارس للأداء
CREATE INDEX IF NOT EXISTS idx_sales_owner_created ON sales (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_owner_invoice ON sales (owner_id, invoice_number);
CREATE INDEX IF NOT EXISTS idx_medicines_owner_expiry ON medicines (owner_id, expiry_date);
CREATE INDEX IF NOT EXISTS idx_medicines_owner_barcode ON medicines (owner_id, barcode);
CREATE INDEX IF NOT EXISTS idx_tx_owner_entity ON financial_transactions (owner_id, entity_id);
CREATE INDEX IF NOT EXISTS idx_purchases_owner_date ON purchase_invoices (owner_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_movements_owner_medicine ON stock_movements (owner_id, medicine_id);
CREATE INDEX IF NOT EXISTS idx_shifts_owner_opened ON shifts (owner_id, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_owner_date ON audit_log (owner_id, date DESC);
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

/** جلب كل صفوف المالك بصفحات (PostgREST يحدّ الرد الواحد بـ 1000 صف) */
async function fetchAllRows(client: SupabaseClient, table: string, ownerId: string): Promise<any[]> {
  const pageSize = 1000;
  const rows: any[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await client
      .from(table)
      .select('*')
      .eq('owner_id', ownerId)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

/**
 * رفع بدفعات؛ إن فشلت دفعة (مثلاً سجل واحد مخالف لقيد) تُعاد
 * سجلاً سجلاً حتى لا يوقف سجل واحد مزامنة الباقي، وتُجمع الأخطاء.
 */
async function upsertChunked(
  client: SupabaseClient,
  table: string,
  rows: Record<string, unknown>[],
  ignoreDuplicates = false
): Promise<SyncFailure[]> {
  const failures: SyncFailure[] = [];
  const onConflict =
    table === 'sync_tombstones' ? 'owner_id,collection,record_id' : 'owner_id,id';
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const { error } = await client.from(table).upsert(chunk, { onConflict, ignoreDuplicates });
    if (!error) continue;
    if (chunk.length === 1) {
      failures.push({ table, id: String(chunk[0].id ?? chunk[0].record_id ?? ''), message: error.message });
      continue;
    }
    for (const row of chunk) {
      const { error: rowError } = await client.from(table).upsert([row], { onConflict, ignoreDuplicates });
      if (rowError) {
        failures.push({ table, id: String(row.id ?? row.record_id ?? ''), message: rowError.message });
      }
    }
  }
  return failures;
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
  private static client: SupabaseClient | null = null;
  private static clientInstanceId: string | null = null;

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
        return {
          url: inst.supabaseConfig.url,
          anonKey: inst.supabaseConfig.anonKey,
          isConnected: true,
        };
      }
    } catch {}

    // Fallback 2: check if environment variables are provided (e.g. Standalone Vercel deployment per pharmacy)
    try {
      const envUrl = (import.meta as any).env?.VITE_SUPABASE_URL;
      const envKey = (import.meta as any).env?.VITE_SUPABASE_ANON_KEY;
      if (envUrl && envKey) {
        return {
          url: String(envUrl).trim(),
          anonKey: String(envKey).trim(),
          isConnected: true,
        };
      }
    } catch {}

    return { url: '', anonKey: '', isConnected: false };
  }

  static saveConfig(config: SupabaseConfig, instanceId?: string): void {
    const targetId = instanceId || safeGetStorage('pharma_active_instance_id_v1') || 'default';
    const key = getSupabaseKey(targetId);
    const { cleanedUrl } = cleanAndValidateSupabaseUrl(config.url);
    const sanitized = {
      ...config,
      url: cleanedUrl || config.url.trim(),
      anonKey: config.anonKey.trim(),
    };
    safeSetStorage(key, JSON.stringify(sanitized));

    // Keep instance record updated as well
    try {
      InstanceService.updateInstanceSupabase(
        targetId,
        sanitized.url && sanitized.anonKey
          ? { url: sanitized.url, anonKey: sanitized.anonKey }
          : undefined
      );
    } catch (e) {
      console.warn('Could not sync instance supabase config:', e);
    }

    this.client = null; // reset client to re-init
    this.clientInstanceId = null;
  }

  static getClient(): SupabaseClient | null {
    const active = safeGetStorage('pharma_active_instance_id_v1') || 'default';
    if (this.client && this.clientInstanceId === active) return this.client;
    const cfg = this.getConfig(active);
    if (cfg.url && cfg.anonKey) {
      try {
        const { cleanedUrl } = cleanAndValidateSupabaseUrl(cfg.url);
        this.client = createClient(cleanedUrl || cfg.url.trim(), cfg.anonKey.trim());
        return this.client;
      } catch (e) {
        console.error('Failed to create Supabase client:', e);
        return null;
      }
    }
    return null;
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

      // Sanitize URL
      const { cleanedUrl, isFixed, fixReason } = cleanAndValidateSupabaseUrl(urlToTest);

      if (!cleanedUrl.includes('.supabase.co')) {
        return {
          success: false,
          message:
            'تنبيه: الرابط المدخل ليس رابط مشروع Supabase صحيح. يجب أن يكون بالشكل: https://[رمز-المشروع].supabase.co وليس رابط لوحة التحكم.',
        };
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
  static async getOwnerId(): Promise<string | null> {
    const client = this.getClient();
    if (!client) return null;
    try {
      const { data } = await client.auth.getSession();
      return data.session?.user?.id || null;
    } catch {
      return null;
    }
  }

  static async getSessionEmail(): Promise<string | null> {
    const client = this.getClient();
    if (!client) return null;
    try {
      const { data } = await client.auth.getSession();
      return data.session?.user?.email || null;
    } catch {
      return null;
    }
  }

  /**
   * مزامنة كاملة متعددة الأجهزة (دمج على مستوى السجل):
   * 1) سحب كل المجموعات من Supabase (بصفحات، لا حد 1000 صف).
   * 2) دمجها مع المحلي: الأحدث يفوز لكل سجل، والسجلات الموجودة على
   *    طرف واحد تبقى، وشواهد الحذف تحذف ما حُذف على جهاز آخر.
   * 3) حفظ النتيجة محلياً (العمل دون إنترنت لا يتأثر إن فشل الرفع).
   * 4) رفع النتيجة المدمجة بدفعات، وحذف الصفوف المحذوفة من الخادم.
   * تشمل: الحسابات، الأدوية، المبيعات، الحركات المالية، المصاريف،
   * المشتريات، حركات المخزون، الورديات، سجل التدقيق، والإعدادات
   * العامة (دون PIN/كلمات مرور/ترخيص). حركات المخزون والتدقيق
   * للإضافة فقط على الخادم فتُرفع بـ ignoreDuplicates.
   */
  static async syncNow(localSnapshot?: Partial<SyncSnapshot>): Promise<SyncResult> {
    const client = this.getClient();
    if (!client) {
      return { success: false, message: 'يرجى إدخال رابط ومفتاح Supabase أولاً.' };
    }
    const ownerId = await this.getOwnerId();
    if (!ownerId) {
      return { success: false, message: 'سجّل الدخول بحساب Supabase أولاً (من نافذة الربط السحابي) ثم أعد المحاولة.' };
    }

    // لقطة واردة من الواجهة قد تحمل طابعاً قديماً لسجل عُدّل للتو
    // (الختم يحدث عند الحفظ في التخزين)، فنحفظها أولاً ليُختم
    // المعدَّل الآن، ثم نقرأ النسخة المختومة من التخزين للدمج.
    if (localSnapshot) {
      const noTrack = { trackDeletions: false };
      if (localSnapshot.entities) AppStorage.saveEntities(localSnapshot.entities, undefined, noTrack);
      if (localSnapshot.medicines) AppStorage.saveMedicines(localSnapshot.medicines, undefined, noTrack);
      if (localSnapshot.sales) AppStorage.saveSales(localSnapshot.sales, undefined, noTrack);
      if (localSnapshot.transactions) AppStorage.saveTransactions(localSnapshot.transactions, undefined, noTrack);
      if (localSnapshot.expenses) AppStorage.saveExpenses(localSnapshot.expenses, undefined, noTrack);
      if (localSnapshot.purchases) AppStorage.savePurchases(localSnapshot.purchases, undefined, noTrack);
      if (localSnapshot.movements) AppStorage.saveMovements(localSnapshot.movements, undefined, noTrack);
      if (localSnapshot.shifts) AppStorage.saveShifts(localSnapshot.shifts, undefined, noTrack);
      if (localSnapshot.audit) AppStorage.saveAudit(localSnapshot.audit, undefined, noTrack);
      if (localSnapshot.settings) AppStorage.saveSettings(localSnapshot.settings);
      if (localSnapshot.tombstones) {
        AppStorage.saveTombstones(mergeTombstones(AppStorage.getTombstones(), localSnapshot.tombstones));
      }
    }
    const local: SyncSnapshot = {
      entities: AppStorage.getEntities(),
      medicines: AppStorage.getMedicines(),
      sales: AppStorage.getSales(),
      transactions: AppStorage.getTransactions(),
      expenses: AppStorage.getExpenses(),
      purchases: AppStorage.getPurchases(),
      movements: AppStorage.getMovements(),
      shifts: AppStorage.getShifts(),
      audit: AppStorage.getAudit(),
      settings: AppStorage.getSettings(),
      tombstones: AppStorage.getTombstones(),
    };

    try {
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

      const remoteTombstones: SyncTombstone[] = tombRows.map((r: any) => ({
        collection: r.collection,
        recordId: r.record_id,
        deletedAt: r.deleted_at,
        version: r.version ?? 1,
      }));

      const stats: Record<string, MergeStats> = {};
      let tombstones = mergeTombstones(local.tombstones, remoteTombstones);
      const mergeCollection = <T extends SyncRecord>(
        collection: SyncCollectionName,
        localList: T[],
        remoteList: T[],
        appendOnly = false
      ): T[] => {
        if (appendOnly) {
          // سجلات إضافة فقط: اتحاد بلا حذف، حتى لا يمحو تقليص القائمة
          // المحلية (حد 30 ألف حركة / 3 آلاف تدقيق) أرشيف الخادم.
          const { merged, stats: st } = mergeRecords(localList, remoteList);
          stats[collection] = st;
          return merged;
        }
        const res = mergeWithTombstones(collection, localList, remoteList, tombstones, []);
        tombstones = res.tombstones;
        stats[collection] = res.stats;
        return res.visible;
      };

      const merged: SyncSnapshot = {
        entities: mergeCollection('entities', local.entities, entRows.map(rowToEntity)),
        medicines: mergeCollection('medicines', local.medicines, normalizeMedicines(medRows.map(rowToMedicine))),
        sales: mergeCollection('sales', local.sales, salesRows.map(rowToSale)),
        transactions: mergeCollection('transactions', local.transactions, txRows.map(rowToTransaction)),
        expenses: mergeCollection('expenses', local.expenses, expRows.map(rowToExpense)),
        purchases: mergeCollection('purchases', local.purchases, purRows.map(rowToPurchase)),
        movements: mergeCollection('movements', local.movements, movRows.map(rowToMovement), true),
        shifts: mergeCollection('shifts', local.shifts, shiftRows.map(rowToShift)),
        audit: mergeCollection('audit', local.audit, auditRows.map(rowToAudit), true),
        settings: mergeSettings(local.settings, settingsRows[0]?.settings_json),
        tombstones,
      };

      // الحفظ المحلي أولاً: إن انقطع الإنترنت أثناء الرفع تبقى النتيجة
      // المدمجة على الجهاز وتُرفع في المزامنة التالية.
      const noTrack = { trackDeletions: false };
      AppStorage.saveEntities(merged.entities, undefined, noTrack);
      AppStorage.saveMedicines(merged.medicines, undefined, noTrack);
      AppStorage.saveSales(merged.sales, undefined, noTrack);
      AppStorage.saveTransactions(merged.transactions, undefined, noTrack);
      AppStorage.saveExpenses(merged.expenses, undefined, noTrack);
      AppStorage.savePurchases(merged.purchases, undefined, noTrack);
      AppStorage.saveMovements(merged.movements, undefined, noTrack);
      AppStorage.saveShifts(merged.shifts, undefined, noTrack);
      AppStorage.saveAudit(merged.audit, undefined, noTrack);
      AppStorage.saveSettings(merged.settings);
      AppStorage.saveTombstones(merged.tombstones);

      const failures: SyncFailure[] = [];
      const push = async (table: string, rows: Record<string, unknown>[], ignoreDuplicates = false) => {
        failures.push(...(await upsertChunked(client, table, rows, ignoreDuplicates)));
      };
      await push('entities', merged.entities.map((e) => entityToRow(e, ownerId)));
      await push('medicines', merged.medicines.map((m) => medicineToRow(m, ownerId)));
      await push('sales', merged.sales.map((s) => saleToRow(s, ownerId)));
      await push('financial_transactions', merged.transactions.map((t) => transactionToRow(t, ownerId)));
      await push('expenses', merged.expenses.map((e) => expenseToRow(e, ownerId)));
      await push('purchase_invoices', merged.purchases.map((p) => purchaseToRow(p, ownerId)));
      await push('stock_movements', merged.movements.map((m) => movementToRow(m, ownerId)), true);
      await push('shifts', merged.shifts.map((s) => shiftToRow(s, ownerId)));
      await push('audit_log', merged.audit.map((a) => auditToRow(a, ownerId)), true);
      await push('pharmacy_settings', [settingsToRow(merged.settings, ownerId)]);
      await push(
        'sync_tombstones',
        merged.tombstones.map((t) => ({
          owner_id: ownerId,
          collection: t.collection,
          record_id: t.recordId,
          deleted_at: t.deletedAt,
          version: t.version || 1,
        }))
      );

      // حذف الصفوف التي حذفها شاهد من جداولها، وإزالة الشواهد التي
      // ألغاها تعديل أحدث من الحذف (حتى لا تحذف السجل لاحقاً).
      const tableOf: Partial<Record<SyncCollectionName, string>> = {
        entities: 'entities',
        medicines: 'medicines',
        sales: 'sales',
        transactions: 'financial_transactions',
        expenses: 'expenses',
        purchases: 'purchase_invoices',
        shifts: 'shifts',
      };
      for (const [collection, table] of Object.entries(tableOf)) {
        const ids = merged.tombstones.filter((t) => t.collection === collection).map((t) => t.recordId);
        for (let i = 0; i < ids.length; i += 500) {
          const { error } = await client
            .from(table as string)
            .delete()
            .eq('owner_id', ownerId)
            .in('id', ids.slice(i, i + 500));
          if (error) failures.push({ table: table as string, message: error.message });
        }
      }
      const survivingKeys = new Set(merged.tombstones.map((t) => `${t.collection}:${t.recordId}`));
      for (const tomb of remoteTombstones) {
        if (survivingKeys.has(`${tomb.collection}:${tomb.recordId}`)) continue;
        const { error } = await client
          .from('sync_tombstones')
          .delete()
          .eq('owner_id', ownerId)
          .eq('collection', tomb.collection)
          .eq('record_id', tomb.recordId);
        if (error) failures.push({ table: 'sync_tombstones', message: error.message });
      }

      const conflicts = Object.values(stats).reduce((sum, st) => sum + st.conflicts, 0);
      const deleted = Object.values(stats).reduce((sum, st) => sum + st.deleted, 0);
      if (failures.length === 0) {
        const cfg = this.getConfig();
        cfg.isConnected = true;
        cfg.lastSyncedAt = new Date().toISOString();
        this.saveConfig(cfg);
      }
      const missingTable = failures.some((f) =>
        /relation|does not exist|schema cache|Could not find the table/i.test(f.message)
      );
      return {
        success: failures.length === 0,
        data: merged,
        stats,
        failures,
        isRlsError: failures.some((f) => /row-level security|policy/i.test(f.message)),
        message:
          failures.length === 0
            ? `اكتملت المزامنة الكاملة بين الأجهزة.${conflicts ? ` حُسم ${conflicts} تعارض بالأحدث لكل سجل.` : ''}${deleted ? ` طُبّق حذف ${deleted} سجل من جهاز آخر.` : ''}`
            : missingTable
              ? 'بعض جداول المزامنة غير موجودة بعد في Supabase. شغّل سكربت المخطط الآمن (الإصدار 3) من تبويب كود إنشاء الجداول ثم أعد المزامنة. بياناتك المحلية محفوظة ولم تُفقد.'
              : `اكتمل الدمج محلياً لكن تعذّر رفع ${failures.length} سجل/عملية (أولها: ${failures[0].table}: ${failures[0].message}). أعد المزامنة عند عودة الاتصال.`,
      };
    } catch (e: any) {
      const errorMsg = e?.message || 'حدث خطأ أثناء المزامنة.';
      const isRls = /row-level security|policy/i.test(errorMsg);
      const missingTable = /relation|does not exist|schema cache|Could not find the table/i.test(errorMsg);
      return {
        success: false,
        isRlsError: isRls,
        message: missingTable
          ? 'جداول المزامنة غير موجودة بعد في Supabase. شغّل سكربت المخطط الآمن (الإصدار 3) من تبويب كود إنشاء الجداول ثم أعد المحاولة. بياناتك المحلية لم تتغير.'
          : isRls
            ? 'سياسات الأمان (RLS) في Supabase تمنع المزامنة. تأكد من تسجيل الدخول وشغّل سكربت المخطط الآمن (الإصدار 3). بياناتك المحلية لم تتغير.'
            : errorMsg,
      };
    }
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
   * مالك الصيدلية (صاحب البيانات) مدير دائماً. العضو الموظف يأخذ
   * دوره من صف عضويته الذي أنشأه المالك، لا من user_metadata القابل
   * للتعديل ذاتياً. إن لم توجد عضوية فالدور صيدلي (الأقل صلاحية).
   * يتطلب إعداداً يدوياً: حساب Supabase Auth منفصل لكل موظف وصف
   * عضوية يضيفه المالك (انظر README).
   */
  static async getServerRole(): Promise<'pharmacist' | 'accountant' | 'admin' | null> {
    const client = this.getClient();
    if (!client) return null;
    const uid = await this.getOwnerId();
    if (!uid) return null;
    try {
      const { data, error } = await client
        .from('pharmacy_members')
        .select('owner_id, role')
        .eq('user_id', uid)
        .limit(1);
      if (error) return null; // الجدول غير مهيأ بعد (قبل الإصدار 3)
      if (!data || data.length === 0) return 'admin'; // حساب المالك نفسه، بلا عضوية موظف
      const role = data[0].role;
      return role === 'admin' || role === 'accountant' ? role : 'pharmacist';
    } catch {
      return null;
    }
  }

  /**
   * فحص الترخيص الخادمي من جدول licenses (قراءة فقط للعميل؛
   * التفعيل من لوحة Supabase أو service_role حصراً).
   * يعيد null إن لم يُهيَّأ ترخيص خادمي بعد، فيبقى الترخيص المحلي
   * هو المرجع ولا يُقفل البرنامج على المستخدم فجأة.
   */
  static async checkServerLicense(): Promise<{
    plan: string;
    isActive: boolean;
    expiresAt: string | null;
    isExpired: boolean;
  } | null> {
    const client = this.getClient();
    if (!client) return null;
    const uid = await this.getOwnerId();
    if (!uid) return null;
    try {
      // RLS يحدّ النتيجة بترخيص المالك أو الصيدلية التي هو عضو فيها
      const { data, error } = await client
        .from('licenses')
        .select('owner_id, plan, is_active, expires_at')
        .limit(5);
      if (error || !data || data.length === 0) return null;
      const own = data.find((r: any) => r.owner_id === uid) || data[0];
      const row = own;
      const expiresAt: string | null = row.expires_at || null;
      return {
        plan: row.plan || 'trial',
        isActive: !!row.is_active,
        expiresAt,
        isExpired: !!expiresAt && new Date(expiresAt).getTime() < Date.now(),
      };
    } catch {
      return null;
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
      await client.auth.signOut();
      return true;
    } catch {
      return false;
    }
  }
}
