import type { PharmacyInstance } from '../services/instanceService';
import { AppStorage } from '../services/storage';

/**
 * Pure helpers extracted from PharmacyInstanceManagerModal.tsx
 * (previously a single ~104KB / ~1866-line component) as a first,
 * behaviour-preserving step toward splitting that file. The text
 * produced here is byte-for-byte the same as the inline version.
 * Covered by src/tests/pharmacyInstanceManagerUtilsTests.ts.
 *
 * Split plan for the rest of the modal (do one step at a time, running
 * `npm test` and the e2e checks after each): (1) the static "guide"
 * tab first (least coupled to state), (2) the "list" tab, (3) the
 * "create" and "supabase" tabs, each with its own form-state hook.
 * The remaining tabs share ~30 state variables and handlers, so
 * splitting them without running the app would risk silent breakage.
 */
export function buildInstanceShareText(
  inst: Pick<PharmacyInstance, 'pharmacyName' | 'username' | 'code' | 'supabaseConfig'>,
  url: string,
): string {
  const cloudInfo = inst.supabaseConfig?.url
    ? `\n☁️ السيرفر السحابي الخاص: متصل ومستقل (${inst.supabaseConfig.url})\n⚡ ميزة: يتصل تلقائياً بالسيرفر السحابي فور فتح الرابط!`
    : `\n💻 وضع التشغيل: محلي معزول`;
  return `🏢 بيانات الدخول والتشغيل لصيدلية: ${inst.pharmacyName}\n🔗 الرابط المباشر:\n${url}\n\n👤 اسم المستخدم: ${inst.username || 'admin'}\n🔑 كلمة المرور: (يُرسلها لك المدير بشكل منفصل)\n🛡️ كود النسخة: ${inst.code}${cloudInfo}`;
}

/** File name for a downloaded full-backup bundle of one instance. */
export function instanceBackupFileName(
  instance: Pick<PharmacyInstance, 'pharmacyName' | 'code'>,
): string {
  return `نسخة_صيدلية_${instance.pharmacyName}_${instance.code}.json`;
}

/** Download a full backup bundle for one pharmacy instance as JSON. */
export function downloadInstanceBackup(
  instance: Pick<PharmacyInstance, 'id' | 'pharmacyName' | 'code'>,
): void {
  const backupJson = AppStorage.exportFullBackup(instance.id);
  const blob = new Blob([backupJson], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = instanceBackupFileName(instance);
  link.click();
  URL.revokeObjectURL(url);
}
