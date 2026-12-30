import { readFileSync } from 'node:fs';

/**
 * فحوص وضوح النصوص (PR #3): تباين محسوب + قواعد CSS الحرجة.
 * لا تلمس unitTests.ts؛ تُشغَّل من runTests.ts بعد اختبارات الوحدة.
 * الهدف منع رجوع ثلاث علل: contrast-boost فوق الداكن يخفي النص،
 * القواعد غير المُطبَّقة تلغي sm:/md:، وقواعد الشاشة تتسرب للطباعة.
 */

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const rgb = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  const lin = rgb.map(c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

export function contrastRatio(fg: string, bg: string): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function runCssClarityTests(): { passed: number; failed: number; results: string[] } {
  let passed = 0;
  let failed = 0;
  const results: string[] = ['\n[CSS] وضوح النصوص: تباين وقواعد حرجة:'];
  const assert = (cond: boolean, label: string) => {
    if (cond) {
      passed++;
      results.push(`  ✅ ${label}`);
    } else {
      failed++;
      results.push(`  ❌ ${label}`);
    }
  };

  // تباين AA للنص الصغير (>= 4.5) في تركيبات الثيم الأربع
  const pairs: Array<[string, string, string]> = [
    // فاتح عادي
    ['#475569', '#ffffff', 'فاتح: ثانوي على أبيض'],
    ['#556579', '#ffffff', 'فاتح: باهت/placeholder على أبيض'],
    ['#556579', '#f1f5f9', 'فاتح: باهت على slate-100'],
    ['#475569', '#e2e8f0', 'فاتح: زر معطل'],
    ['#0f766e', '#ffffff', 'فاتح: حلقة تركيز'],
    // فاتح + وضوح عالٍ
    ['#1e293b', '#ffffff', 'فاتح+وضوح: رمادي على أبيض'],
    ['#09090b', '#ffffff', 'فاتح+وضوح: حقل إدخال'],
    ['#064e3b', '#ecfdf5', 'فاتح+وضوح: تنبيه نجاح'],
    // داكن عادي (سطح #111a2e وخلفية #0b1220)
    ['#f1f5f9', '#111a2e', 'داكن: أساسي على سطح'],
    ['#cbd5e1', '#111a2e', 'داكن: ثانوي على سطح'],
    ['#a3b2c8', '#111a2e', 'داكن: باهت على سطح'],
    ['#94a3b8', '#0b1220', 'داكن: placeholder'],
    ['#cbd5e1', '#1e293b', 'داكن: زر معطل'],
    ['#2dd4bf', '#0b1220', 'داكن: حلقة تركيز'],
    // داكن + وضوح عالٍ (التركيبة التي كانت تُخفي النص)
    ['#cbd5e1', '#111a2e', 'داكن+وضوح: slate-400/500 على سطح'],
    ['#e2e8f0', '#172036', 'داكن+وضوح: خلية جدول'],
    ['#f1f5f9', '#172036', 'داكن+وضوح: ترويسة جدول'],
    ['#f1f5f9', '#0b1220', 'داكن+وضوح: حقل إدخال'],
    ['#a3b2c8', '#0b1220', 'داكن+وضوح: placeholder'],
    ['#7dd3fc', '#082f3a', 'داكن+وضوح: زر تعديل جدول'],
    ['#fda4af', '#3f0d1a', 'داكن+وضوح: زر حذف جدول'],
    // نص فوق خلفيات داكنة/ملونة في الثيم الفاتح (استثناءات --on-dark-*)
    ['#cbd5e1', '#1e293b', 'استثناء: slate-300 فوق slate-800'],
    ['#aebdd1', '#1e293b', 'استثناء: slate-400 فوق slate-800'],
    ['#a3b2c8', '#334155', 'استثناء: slate-500 فوق slate-700'],
    ['#34d399', '#064e3b', 'استثناء: emerald فوق emerald-900'],
    ['#fbbf24', '#78350f', 'استثناء: amber فوق amber-900'],
    ['#ffffff', '#047857', 'استثناء: أبيض فوق emerald-700'],
    ['#3b1d02', '#d97706', 'استثناء: داكن فوق amber-600'],
    ['#3b1d02', '#f59e0b', 'استثناء: داكن فوق amber-500'],
    // طباعة: حبر داكن على أبيض
    ['#374151', '#ffffff', 'طباعة: رمادي كان فاتحاً'],
    ['#047857', '#ffffff', 'طباعة: أخضر دلالي'],
    ['#be123c', '#ffffff', 'طباعة: أحمر دلالي'],
  ];
  for (const [fg, bg, label] of pairs) {
    const ratio = contrastRatio(fg, bg);
    assert(ratio >= 4.5, `${label} (${fg} على ${bg} = ${ratio.toFixed(2)}:1)`);
  }

  // قواعد CSS الحرجة (فحص نصي؛ التجربة البصرية تبقى يدوية)
  let css = '';
  try {
    css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
  } catch {
    css = readFileSync('src/index.css', 'utf8');
  }
  const has = (needle: string, label: string) => assert(css.includes(needle), label);

  has('html.contrast-boost:not(.dark)', 'وضوح عالٍ فاتح محروس بـ :not(.dark) فلا يفرض #1e293b على الداكن');
  has('html.dark.contrast-boost', 'قسم صريح للداكن+الوضوح العالي');
  has('html.dark.contrast-boost table td', 'داكن+وضوح: خلايا جدول فاتحة');
  has('html.dark.contrast-boost input::placeholder', 'داكن+وضوح: placeholder فاتح');
  has('@layer utilities', 'قواعد الوضوح العامة في طبقة utilities');
  has('[class*="text-[11px]"]:not(:where([class*="sm:text-"]', 'حد الأحجام يستثني sm:text- التجاوبي');
  has('@media (max-width: 639.98px)', 'حد الأحجام تحت sm فقط عند وجود حجم تجاوبي');
  has('[class*="hover:text-"]', 'الاستثناءات تستثني hover:text-');
  has('--on-dark-400:#aebdd1', 'متغير نص فوق خلفية داكنة');
  has('[class~="bg-blue-700"]', 'استثناء خلفية زرقاء داكنة');
  has('[class~="bg-rose-900"]', 'استثناء خلفية وردية داكنة');
  has('[class~="from-indigo-950"]', 'استثناء تدرج نيلي داكن');
  has('[class~="bg-amber-600"]', 'استثناء خلفية كهرمانية متوسطة');
  has('--on-dark-300:initial', 'تصفير متغير الداكن فوق بطاقة فاتحة');
  has('body:has(.receipt-print)', 'طباعة: عزل الإيصال عن التطبيق');
  has('header, aside, nav, .no-print', 'طباعة: إخفاء الترويسة والشريط الجانبي والتنقل');
  assert(
    css.lastIndexOf('@media print') > css.lastIndexOf('@media screen'),
    'طباعة: كتلة @media print أخيرة فتتغلب على قواعد الثيمات',
  );
  assert(
    !/^\s*button:disabled \{/m.test(css.slice(css.lastIndexOf('@media print'))),
    'طباعة: قاعدة الزر المعطل لا تتسرب بعد كتلة الطباعة',
  );

  results.push(`\n=== وضوح CSS: تم بنجاح: ${passed} | فشل: ${failed} ===`);
  return { passed, failed, results };
}
