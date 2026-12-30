import React, { useEffect, useState } from 'react';
import { BadgeCheck, Building2, CalendarClock, MonitorSmartphone, Phone, ShieldCheck, Users } from 'lucide-react';
import { AppSettings } from '../types';
import { SupabaseService } from '../services/supabaseService';
import { InstanceService } from '../services/instanceService';
import {
  LicenseEvaluation,
  NEW_PHARMACY_ONBOARDING_STEPS_AR,
  ServerLicense,
  cacheVerifiedLicense,
  evaluateLicense,
  evaluateOffline,
  getOrCreateDeviceId,
  readCachedLicense,
} from '../services/licenseService';

/**
 * قسم الاشتراك والترخيص: يعرض خطة الصيدلية وحالتها من الخادم عند
 * الربط، أو الترخيص المحلي للنسخ القائمة، مع حدود الأجهزة/المستخدمين
 * وطريقة التجديد وخطوات إعداد صيدلية جديدة وعزل البيانات.
 */
export const SubscriptionPanel: React.FC<{ settings: AppSettings }> = ({ settings }) => {
  const [serverLicense, setServerLicense] = useState<ServerLicense | null>(null);
  const [evaluation, setEvaluation] = useState<LicenseEvaluation>(() =>
    evaluateLicense(null)
  );
  const [checking, setChecking] = useState(false);
  const instance = InstanceService.getActiveInstance();

  const check = async () => {
    setChecking(true);
    try {
      const lic = await SupabaseService.checkServerLicense();
      if (lic) {
        setServerLicense(lic);
        cacheVerifiedLicense(instance.id, lic);
        const registered = await SupabaseService.registerLicenseDevice(
          getOrCreateDeviceId(instance.id)
        );
        setEvaluation(
          evaluateLicense(lic, { thisDeviceRegistered: registered === 'registered' || registered === 'exists' })
        );
      } else {
        setServerLicense(null);
        setEvaluation(evaluateOffline(readCachedLicense(instance.id)));
      }
    } catch {
      setEvaluation(evaluateOffline(readCachedLicense(instance.id)));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const local = settings.license;
  const planLabel = serverLicense?.plan || local?.planType || 'trial';
  const expiryLabel =
    serverLicense?.expiresAt?.slice(0, 10) ||
    (local?.planType === 'lifetime' ? 'دائم' : local?.expiryDate || '—');
  const stateColor =
    evaluation.state === 'active' || evaluation.state === 'trial'
      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
      : evaluation.state === 'expired' || evaluation.state === 'suspended' || evaluation.state === 'device_limit'
        ? 'bg-rose-50 text-rose-800 border-rose-200'
        : 'bg-amber-50 text-amber-900 border-amber-200';

  return (
    <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6 space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h3 className="font-black text-slate-900 flex items-center gap-2">
          <BadgeCheck className="w-5 h-5 text-teal-700" />
          اشتراك الصيدلية والترخيص
        </h3>
        <button
          onClick={() => void check()}
          disabled={checking}
          className="px-3 py-1.5 rounded-xl bg-teal-700 text-white text-sm font-bold disabled:bg-slate-200 disabled:text-slate-600"
        >
          {checking ? 'جارٍ التحقق…' : 'تحقق من الاشتراك'}
        </button>
      </div>

      <div className={`rounded-2xl border p-4 text-sm font-bold ${stateColor}`}>
        {evaluation.messageAr}
        {evaluation.daysLeft !== null && evaluation.daysLeft >= 0 && (
          <span> (متبقٍ {evaluation.daysLeft} يوم)</span>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
        <div className="rounded-2xl bg-slate-50 border border-slate-200 p-3">
          <div className="text-slate-600 font-bold flex items-center gap-1"><Building2 className="w-4 h-4" /> الصيدلية</div>
          <div className="font-black text-slate-900 mt-1">{instance.pharmacyName}</div>
          <div className="text-slate-600">{instance.code}</div>
        </div>
        <div className="rounded-2xl bg-slate-50 border border-slate-200 p-3">
          <div className="text-slate-600 font-bold">الخطة</div>
          <div className="font-black text-slate-900 mt-1">{planLabel}</div>
          <div className="text-slate-600">{serverLicense ? 'ترخيص خادمي' : 'ترخيص محلي (نسخة قائمة)'}</div>
        </div>
        <div className="rounded-2xl bg-slate-50 border border-slate-200 p-3">
          <div className="text-slate-600 font-bold flex items-center gap-1"><CalendarClock className="w-4 h-4" /> الانتهاء</div>
          <div className="font-black text-slate-900 mt-1">{expiryLabel}</div>
          <div className="text-slate-600">سماح {serverLicense?.graceDays ?? 14} يوم بعد الانتهاء</div>
        </div>
        <div className="rounded-2xl bg-slate-50 border border-slate-200 p-3">
          <div className="text-slate-600 font-bold flex items-center gap-1"><MonitorSmartphone className="w-4 h-4" /> الأجهزة / المستخدمون</div>
          <div className="font-black text-slate-900 mt-1">
            {serverLicense ? `${serverLicense.deviceCount ?? '—'} / ${serverLicense.maxDevices}` : '—'}
            {' · '}
            <Users className="w-4 h-4 inline" /> {serverLicense ? `${serverLicense.userCount ?? '—'} / ${serverLicense.maxUsers}` : '—'}
          </div>
          <div className="text-slate-600">حسب حدود الخطة</div>
        </div>
      </div>

      <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 text-sm space-y-2">
        <div className="font-black text-slate-900 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-teal-700" /> عزل بيانات كل صيدلية
        </div>
        <p className="text-slate-700 font-bold">
          كل صيدلية نسخة محلية معزولة وحساب Supabase خاص بها (أو عضوية معزولة بسياسات RLS).
          النسخة المربوطة بحساب لا تُرفع لحساب أو مشروع آخر، حتى لا تختلط بيانات صيدليتين.
          التفعيل والتجديد من مزوّد البرنامج على الخادم، ولا تُحفظ أسرار ترخيص في هذا الجهاز.
        </p>
        <p className="text-slate-700 font-bold flex items-center gap-2">
          <Phone className="w-4 h-4" />
          للتجديد أو ترقية الخطة تواصل مع {settings.designerName || 'مزوّد البرنامج'}
          {settings.designerPhone ? ` — ${settings.designerPhone}` : ''}
          {settings.designerEmail ? ` — ${settings.designerEmail}` : ''}
        </p>
      </div>

      <details className="rounded-2xl bg-slate-50 border border-slate-200 p-4 text-sm">
        <summary className="font-black text-slate-900 cursor-pointer">
          إعداد صيدلية جديدة خطوة بخطوة
        </summary>
        <ol className="list-decimal pr-5 mt-3 space-y-1.5 text-slate-700 font-bold">
          {NEW_PHARMACY_ONBOARDING_STEPS_AR.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      </details>
    </div>
  );
};
