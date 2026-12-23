/*
檔案用途：集中刪除帳號後仍保留病人紀錄與稽核證據的三語告知。
所在層：src/features/system-admin 的公開政策文案，不執行刪除或授權操作。
主要關聯：PrivacyPage、TermsPage、PrivacyPolicyUpdateScreen；資料契約見 docs/architecture/account-deletion-retention.md。
*/
import type { LocalizedText } from '../../lib/i18n'

// 只有資料庫能可靠綁定作者的署名會匿名化；舊署名無法證明歸屬時必須明說會原樣保留。
export const ACCOUNT_DELETION_DISCLOSURE: LocalizedText = {
  zh: '您可在「設定」刪除登入帳號、帳號設定與存取權限。照護對象的健康、照護與用藥紀錄會保留，原本獲授權的其他照護者仍可依權限存取；只有系統能可靠確認屬於您的記錄者電子郵件欄位會改成匿名標記。無法確認歸屬的舊署名會保留原樣。這不會清除所有個人資料：自由文字、歷史快照、稽核、同意證據與已接受的邀請仍可能保留身分資訊，依各自保存規則處理；付款紀錄另依《隱私權政策》中「付款處理」的保存說明保留。刪除帳號不等於刪除病人紀錄，也不保證抹除所有身分痕跡。',
  id: 'Di Pengaturan, Anda dapat menghapus akun masuk, pengaturan akun, dan hak akses. Catatan kesehatan, perawatan, dan obat milik penerima perawatan tetap disimpan; perawat lain yang sudah diberi izin tetap dapat mengaksesnya sesuai hak masing-masing. Hanya kolom email pencatat yang dapat dipastikan oleh sistem terhubung ke akun Anda yang diganti dengan penanda anonim; atribusi lama yang kepemilikannya tidak dapat dipastikan tetap seperti semula. Tidak semua data pribadi dihapus: teks bebas, salinan riwayat, catatan audit, bukti persetujuan, dan undangan yang sudah diterima masih dapat memuat informasi identitas dan mengikuti aturan penyimpanannya masing-masing. Catatan pembayaran disimpan sesuai penjelasan “Pemrosesan pembayaran” dalam Kebijakan Privasi. Menghapus akun tidak berarti menghapus catatan pasien dan tidak menjamin semua jejak identitas terhapus.',
  en: 'In Settings, you can delete your login account, account settings, and access permissions. The care recipient’s health, care, and medication records are retained; other already authorized caregivers can still access them according to their permissions. Only recorder email fields that the system can reliably link to your account are replaced with anonymous markers; older attributions with uncertain ownership remain unchanged. This does not erase all personal data: free text, historical snapshots, audit records, consent evidence, and accepted invitations may still contain identifying information and follow their own retention rules. Payment records are retained as described in “Payment processing” in the Privacy Policy. Deleting an account does not delete patient records or guarantee removal of every identifying trace.',
}
