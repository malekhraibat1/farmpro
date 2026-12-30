import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Printer,
  ShoppingBasket,
} from 'lucide-react';
import { Medicine, SaleInvoice, StockMovement } from '../types';
import {
  ALERT_COVER_MAX,
  ALERT_COVER_MIN,
  ALERT_KIND_LABELS,
  ALERT_PERIOD_MAX,
  ALERT_PERIOD_MIN,
  AlertKind,
  AlertSeverity,
  SEVERITY_LABELS,
  applyDraftOverrides,
  buildPurchaseDraft,
  computeAlerts,
  draftTotal,
  parseDaysInput,
  parseQtyInput,
  purchaseDraftToCsv,
  purchaseDraftToWhatsAppText,
  summarizeAlerts,
  tryCopyText,
} from '../services/alertsService';

interface SmartAlertsPanelProps {
  medicines: Medicine[];
  sales: SaleInvoice[];
  movements: StockMovement[];
  currency: string;
  pharmacyName?: string;
}

const SEVERITY_CLS: Record<AlertSeverity, string> = {
  critical: 'bg-rose-100 text-rose-900 border-rose-300',
  high: 'bg-orange-100 text-orange-900 border-orange-300',
  medium: 'bg-amber-100 text-amber-900 border-amber-300',
  low: 'bg-sky-100 text-sky-900 border-sky-300',
};

const KIND_ORDER: AlertKind[] = ['expired', 'invalid_date', 'out_of_stock', 'expiry', 'low_cover', 'below_min', 'stagnant'];

/**
 * لوحة التنبيهات الذكية ومسودة طلب الشراء داخل شاشة المخزون.
 * كل الحساب في alertsService (نقي)؛ هنا العرض والتعديل والتصدير فقط،
 * بنفس أنماط التصدير الموجودة: نسخ نص للواتساب، وطباعة، وتنزيل ملف.
 */
export const SmartAlertsPanel: React.FC<SmartAlertsPanelProps> = ({
  medicines,
  sales,
  movements,
  currency,
  pharmacyName,
}) => {
  const [open, setOpen] = useState(true);
  const [kindFilter, setKindFilter] = useState<AlertKind | 'all'>('all');
  // القيم المؤكَّدة فقط تدخل الحساب؛ النص أثناء الكتابة لا يقفز ولا يعيد الحساب
  const [period, setPeriod] = useState(30);
  const [cover, setCover] = useState(30);
  const [periodText, setPeriodText] = useState('30');
  const [coverText, setCoverText] = useState('30');
  const [periodError, setPeriodError] = useState('');
  const [coverError, setCoverError] = useState('');
  const [qtyOverride, setQtyOverride] = useState<Record<string, number>>({});
  const [qtyText, setQtyText] = useState<Record<string, string>>({});
  const [qtyError, setQtyError] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [manualText, setManualText] = useState('');

  const commitPeriod = () => {
    const r = parseDaysInput(periodText, ALERT_PERIOD_MIN, ALERT_PERIOD_MAX, 'فترة المبيعات');
    if (!r.ok) {
      setPeriodError(r.error);
      return;
    }
    setPeriodError('');
    setPeriod(r.value);
    setPeriodText(String(r.value));
    setQtyText({});
    setQtyError({});
  };
  const commitCover = () => {
    const r = parseDaysInput(coverText, ALERT_COVER_MIN, ALERT_COVER_MAX, 'أيام التغطية');
    if (!r.ok) {
      setCoverError(r.error);
      return;
    }
    setCoverError('');
    setCover(r.value);
    setCoverText(String(r.value));
    setQtyText({});
    setQtyError({});
  };
  const commitQty = (medicineId: string) => {
    const text = qtyText[medicineId];
    if (text === undefined) return;
    const r = parseQtyInput(text);
    if (!r.ok) {
      setQtyError({ ...qtyError, [medicineId]: r.error });
      return;
    }
    const nextError = { ...qtyError };
    delete nextError[medicineId];
    setQtyError(nextError);
    setQtyOverride({ ...qtyOverride, [medicineId]: r.value });
    setQtyText({ ...qtyText, [medicineId]: String(r.value) });
  };

  const alerts = useMemo(
    () => computeAlerts(medicines, sales, movements, { periodDays: period }),
    [medicines, sales, movements, period]
  );
  const summary = useMemo(() => summarizeAlerts(alerts), [alerts]);
  const visibleAlerts = kindFilter === 'all' ? alerts : alerts.filter(a => a.kind === kindFilter);

  const draft = useMemo(
    () => buildPurchaseDraft(medicines, sales, { periodDays: period, coverDays: cover }),
    [medicines, sales, period, cover]
  );
  const draftLines = useMemo(
    () => applyDraftOverrides(draft.lines, qtyOverride),
    [draft.lines, qtyOverride]
  );
  const total = draftTotal(draftLines);
  const activeLines = draftLines.filter(l => l.suggestedQty > 0).length;

  const copyWhatsApp = async () => {
    const text = purchaseDraftToWhatsAppText(draftLines, { pharmacyName, date: draft.generatedAt });
    const copied = await tryCopyText(
      text,
      navigator.clipboard ? t => navigator.clipboard.writeText(t) : null
    );
    if (copied) {
      setManualText('');
      setMsg({ kind: 'ok', text: 'تم نسخ مسودة الطلبية، يمكنك لصقها في واتساب.' });
      return;
    }
    // بديل قديم للمتصفحات/الأذونات التي تمنع Clipboard API
    let legacyCopied = false;
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      legacyCopied = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch {
      legacyCopied = false;
    }
    if (legacyCopied) {
      setManualText('');
      setMsg({ kind: 'ok', text: 'تم نسخ مسودة الطلبية، يمكنك لصقها في واتساب.' });
    } else {
      // لا نجاح كاذب: نعرض النص للنسخ اليدوي
      setManualText(text);
      setMsg({ kind: 'error', text: 'تعذّر النسخ التلقائي — انسخ نص الطلبية يدوياً من المربع أدناه.' });
    }
  };

  const downloadCsv = () => {
    try {
      const csv = purchaseDraftToCsv(draftLines, currency);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `مسودة_طلب_شراء_${draft.generatedAt}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMsg({ kind: 'ok', text: 'بدأ تنزيل ملف CSV لمسودة الطلبية.' });
    } catch {
      setMsg({ kind: 'error', text: 'تعذّر تنزيل ملف CSV — جرّب نسخ الواتساب أو الطباعة.' });
    }
  };

  return (
    <section
      dir="rtl"
      className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden"
      aria-label="التنبيهات الذكية ومسودة طلب الشراء"
    >
      <div className="p-4 sm:p-5 flex flex-wrap items-center gap-3 justify-between border-b border-slate-100">
        <div className="flex items-center gap-2.5">
          <span className="w-9 h-9 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 flex items-center justify-center">
            <BellRing className="w-5 h-5" />
          </span>
          <div>
            <h3 className="font-black text-slate-900 text-sm sm:text-base">
              التنبيهات الذكية ومسودة طلب الشراء
            </h3>
            <p className="text-[11px] text-slate-500">
              قرب الانتهاء (30/60/90 يوماً)، النفاد وقرب النفاد بمعدل مبيعاتك الفعلي، والراكد بلا حركة
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {summary.bySeverity.critical > 0 && (
            <span className={`px-2.5 py-1 rounded-xl border text-xs font-black ${SEVERITY_CLS.critical}`}>
              {summary.bySeverity.critical} حرج
            </span>
          )}
          {summary.bySeverity.high > 0 && (
            <span className={`px-2.5 py-1 rounded-xl border text-xs font-black ${SEVERITY_CLS.high}`}>
              {summary.bySeverity.high} عالية
            </span>
          )}
          <span className="px-2.5 py-1 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold text-slate-700">
            {summary.total} تنبيه
          </span>
          <button
            onClick={() => setOpen(v => !v)}
            className="px-3 py-1.5 rounded-xl border border-slate-300 text-xs font-black hover:bg-slate-100 flex items-center gap-1"
            aria-expanded={open}
          >
            {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            {open ? 'طيّ' : 'عرض'}
          </button>
        </div>
      </div>

      {open && (
        <div className="p-4 sm:p-5 space-y-5 text-xs text-slate-900">
          {/* ملخص سريع */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200">
              <span className="font-bold text-rose-800 block">منتهي / تالف التاريخ / نافد</span>
              <span className="text-lg font-black font-mono text-rose-900">
                {summary.byKind.expired + summary.byKind.invalid_date + summary.byKind.out_of_stock}
              </span>
              {(summary.expiredValue > 0 || summary.invalidDateValue > 0) && (
                <span className="block text-[11px] text-rose-700">
                  منتهي: {summary.expiredValue.toFixed(2)} · تالف: {summary.invalidDateValue.toFixed(2)} {currency}
                </span>
              )}
            </div>
            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200">
              <span className="font-bold text-amber-800 block">ينتهي خلال 30 / 60 / 90 يوم</span>
              <span className="text-lg font-black font-mono text-amber-900">
                {summary.expiryWindows.within30} / {summary.expiryWindows.within60} /{' '}
                {summary.expiryWindows.within90}
              </span>
              <span className="block text-[11px] text-amber-700">
                قيمة قرب الانتهاء: {summary.expiryValueAtRisk.toFixed(2)} {currency}
              </span>
            </div>
            <div className="p-3 rounded-2xl bg-orange-50 border border-orange-200">
              <span className="font-bold text-orange-800 block">قرب نفاد / تحت الحد الأدنى</span>
              <span className="text-lg font-black font-mono text-orange-900">
                {summary.byKind.low_cover + summary.byKind.below_min}
              </span>
            </div>
            <div className="p-3 rounded-2xl bg-sky-50 border border-sky-200">
              <span className="font-bold text-sky-800 block">تشغيلات راكدة</span>
              <span className="text-lg font-black font-mono text-sky-900">{summary.byKind.stagnant}</span>
              <span className="block text-[11px] text-sky-700">
                مجمّد: {summary.stagnantValue.toFixed(2)} {currency}
              </span>
            </div>
          </div>

          {/* فلاتر نوع التنبيه */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setKindFilter('all')}
              className={`px-3 py-1.5 rounded-xl font-black border-2 ${
                kindFilter === 'all'
                  ? 'bg-slate-950 text-white border-black'
                  : 'bg-white text-slate-900 border-slate-300 hover:bg-slate-100'
              }`}
            >
              الكل ({summary.total})
            </button>
            {KIND_ORDER.filter(k => summary.byKind[k] > 0).map(k => (
              <button
                key={k}
                onClick={() => setKindFilter(k)}
                className={`px-3 py-1.5 rounded-xl font-black border-2 ${
                  kindFilter === k
                    ? 'bg-slate-950 text-white border-black'
                    : 'bg-white text-slate-900 border-slate-300 hover:bg-slate-100'
                }`}
              >
                {ALERT_KIND_LABELS[k]} ({summary.byKind[k]})
              </button>
            ))}
            <span className="ms-auto flex items-center gap-2">
              <label className="font-black" htmlFor="alerts-period">
                معدل المبيعات لآخر (يوم):
              </label>
              <input
                id="alerts-period"
                type="text"
                inputMode="numeric"
                value={periodText}
                onChange={e => setPeriodText(e.target.value)}
                onBlur={commitPeriod}
                onKeyDown={e => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                }}
                aria-invalid={!!periodError}
                aria-describedby={periodError ? 'alerts-period-error' : undefined}
                className="w-20 p-1.5 rounded-lg border border-slate-300 font-mono font-black text-center"
              />
            </span>
            {periodError && (
              <span id="alerts-period-error" role="alert" className="w-full text-[11px] font-black text-rose-700">
                {periodError} القيمة الحالية {period} يوماً لم تتغيّر.
              </span>
            )}
          </div>

          {/* قائمة التنبيهات */}
          {visibleAlerts.length === 0 ? (
            <div className="p-6 text-center font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-2xl">
              لا تنبيهات من هذا النوع حالياً. المخزون سليم.
            </div>
          ) : (
            <ul className="divide-y divide-slate-100 max-h-96 overflow-y-auto rounded-2xl border border-slate-100">
              {visibleAlerts.slice(0, 100).map(a => (
                <li key={a.id} className="p-3 flex flex-wrap items-start gap-2 hover:bg-slate-50">
                  <span
                    className={`px-2 py-0.5 rounded-lg border font-black shrink-0 ${SEVERITY_CLS[a.severity]}`}
                  >
                    {SEVERITY_LABELS[a.severity]}
                  </span>
                  <span className="px-2 py-0.5 rounded-lg bg-slate-100 border border-slate-200 font-bold shrink-0">
                    {ALERT_KIND_LABELS[a.kind]}
                    {a.expiryWindow ? ` · ≤${a.expiryWindow} يوم` : ''}
                  </span>
                  <span className="font-black">{a.medicineName}</span>
                  <span className="text-slate-600 flex-1 min-w-48">{a.message}</span>
                  {a.valueAtCost > 0 && (
                    <span className="font-mono font-bold text-slate-700 shrink-0">
                      {a.valueAtCost.toFixed(2)} {currency}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {visibleAlerts.length > 100 && (
            <p className="text-[11px] text-slate-500 font-bold">
              يُعرض أول 100 تنبيه بالأولوية من أصل {visibleAlerts.length} — صفِّ حسب النوع لرؤية الباقي.
            </p>
          )}

          {/* مسودة طلب الشراء */}
          <div className="border-t border-slate-200 pt-4 space-y-3">
            <div className="flex flex-wrap items-center gap-3 justify-between">
              <h4 className="font-black text-sm flex items-center gap-2">
                <ShoppingBasket className="w-4 h-4 text-cyan-700" />
                مسودة طلب شراء شبه تلقائية ({activeLines} صنف)
              </h4>
              <span className="flex items-center gap-2">
                <label className="font-black" htmlFor="draft-cover">
                  غطِّ احتياج (يوم):
                </label>
                <input
                  id="draft-cover"
                  type="text"
                  inputMode="numeric"
                  value={coverText}
                  onChange={e => setCoverText(e.target.value)}
                  onBlur={commitCover}
                  onKeyDown={e => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  }}
                  aria-invalid={!!coverError}
                  aria-describedby={coverError ? 'draft-cover-error' : undefined}
                  className="w-20 p-1.5 rounded-lg border border-slate-300 font-mono font-black text-center"
                />
              </span>
            </div>
            {coverError && (
              <p id="draft-cover-error" role="alert" className="text-[11px] font-black text-rose-700">
                {coverError} القيمة الحالية {cover} يوماً لم تتغيّر.
              </p>
            )}
            <p className="text-[11px] text-slate-500 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600" />
              الكميات مقترحة من مبيعاتك الفعلية والحد الأدنى — راجعها وعدّلها قبل الإرسال (صفر = استبعاد
              الصنف). المسودة لا تُنشئ فاتورة شراء ولا تُرسل شيئاً تلقائياً.
            </p>

            {draftLines.length === 0 ? (
              <div className="p-6 text-center font-bold text-slate-600 bg-slate-50 border border-slate-200 rounded-2xl">
                لا نواقص تستدعي طلباً حالياً.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-2xl border border-slate-100">
                <table className="w-full text-right">
                  <thead className="bg-slate-100/90 text-slate-700 font-black">
                    <tr>
                      <th className="p-2">الصنف</th>
                      <th className="p-2">الشركة</th>
                      <th className="p-2">المخزون</th>
                      <th className="p-2">مبيع/{period}ي</th>
                      <th className="p-2">التغطية (يوم)</th>
                      <th className="p-2">الكمية المقترحة</th>
                      <th className="p-2">التكلفة التقديرية</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {draftLines.map(l => (
                      <tr key={l.medicineId} className={l.suggestedQty === 0 ? 'opacity-50' : ''}>
                        <td className="p-2 font-black">
                          {l.medicineName}
                          {l.strength ? <span className="font-bold text-slate-500"> {l.strength}</span> : null}
                        </td>
                        <td className="p-2">{l.manufacturer}</td>
                        <td className="p-2 font-mono">{l.stock}</td>
                        <td className="p-2 font-mono">{l.soldInPeriod}</td>
                        <td className="p-2 font-mono">{l.coverDays ?? '—'}</td>
                        <td className="p-2">
                          <input
                            type="text"
                            inputMode="numeric"
                            value={qtyText[l.medicineId] ?? String(l.suggestedQty)}
                            onChange={e => setQtyText({ ...qtyText, [l.medicineId]: e.target.value })}
                            onBlur={() => commitQty(l.medicineId)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                            }}
                            aria-invalid={!!qtyError[l.medicineId]}
                            className="w-20 p-1.5 rounded-lg border border-slate-400 text-center font-mono font-black"
                            aria-label={`الكمية المطلوبة ${l.medicineName}`}
                          />
                          {qtyError[l.medicineId] && (
                            <span role="alert" className="block text-[10px] font-black text-rose-700 mt-1">
                              {qtyError[l.medicineId]}
                            </span>
                          )}
                        </td>
                        <td className="p-2 font-mono font-bold">
                          {l.estimatedCost.toFixed(2)} {currency}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-black">
                التكلفة التقديرية للمسودة:{' '}
                <span className="font-mono">
                  {total.toFixed(2)} {currency}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={copyWhatsApp}
                  disabled={activeLines === 0}
                  className="px-3 py-2 rounded-xl border border-slate-300 font-bold hover:bg-slate-100 disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Copy className="w-4 h-4" /> نسخ للواتساب
                </button>
                <button
                  onClick={downloadCsv}
                  disabled={activeLines === 0}
                  className="px-3 py-2 rounded-xl border border-slate-300 font-bold hover:bg-slate-100 disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Download className="w-4 h-4" /> تصدير CSV
                </button>
                <button
                  onClick={() => window.print()}
                  className="px-3 py-2 rounded-xl bg-slate-900 text-white font-black flex items-center gap-1.5"
                >
                  <Printer className="w-4 h-4" /> طباعة
                </button>
              </div>
            </div>
            {msg && (
              <div
                role="status"
                className={`p-3 rounded-xl border font-black ${
                  msg.kind === 'ok'
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                    : 'bg-rose-50 border-rose-300 text-rose-900'
                }`}
              >
                {msg.text}
              </div>
            )}
            {manualText && (
              <textarea
                readOnly
                value={manualText}
                rows={8}
                onFocus={e => e.target.select()}
                aria-label="نص الطلبية للنسخ اليدوي"
                className="w-full p-3 rounded-xl border border-slate-300 bg-slate-50 font-bold"
              />
            )}
          </div>
        </div>
      )}
    </section>
  );
};
