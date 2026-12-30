import { runAllTests } from './unitTests';
import { runPharmacyInstanceManagerUtilsTests } from './pharmacyInstanceManagerUtilsTests';
import { runCssClarityTests } from './cssClarityTests';

async function main() {
  console.log('تشغيل اختبارات الأمان لنظام FarmPro...\n');
  const res = await runAllTests();
  const extra = runPharmacyInstanceManagerUtilsTests();
  const cssRes = runCssClarityTests();
  [...res.results, ...extra.results, ...cssRes.results].forEach(line => console.log(line));
  const failed = res.failed + extra.failed + cssRes.failed;
  if (failed > 0) {
    console.error(`\nفشل ${failed} اختبار!`);
    process.exit(1);
  } else {
    console.log('\nجميع اختبارات الوحدة الأمنية اجتازت بنجاح 100%! 🎉');
    process.exit(0);
  }
}

main().catch(err => {
  console.error('حدث خطأ أثناء تشغيل الاختبارات:', err);
  process.exit(1);
});
