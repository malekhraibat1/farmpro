import { runAllTests } from './unitTests';
import { runCssClarityTests } from './cssClarityTests';
import { runPharmacyInstanceManagerUtilsTests } from './pharmacyInstanceManagerUtilsTests';

async function main() {
  console.log('تشغيل اختبارات الأمان لنظام FarmPro...\n');
  const res = await runAllTests();
  const cssRes = runCssClarityTests();
  const extra = runPharmacyInstanceManagerUtilsTests();
  [...res.results, ...cssRes.results, ...extra.results].forEach(line => console.log(line));
  const failed = res.failed + cssRes.failed + extra.failed;
  if (failed > 0) {
    console.error(`\nفشل ${failed} اختبار!`);
    process.exit(1);
  } else {
    console.log('\nجميع اختبارات الوحدة الأمنية ووضوح CSS اجتازت بنجاح 100%! 🎉');
    process.exit(0);
  }
}

main().catch(err => {
  console.error('حدث خطأ أثناء تشغيل الاختبارات:', err);
  process.exit(1);
});
