/*
檔案用途：求助流程的三語系統文案；自由文字維持原文。
所在層：care-family 畫面文案層。
主要關聯：CareHelpPanel、CareHelpCard、useCareHelp、careHelp.ts。
*/
import type { LocalizedText } from '../../../../lib/i18n'
import type { CareHelpAction, CareHelpKind, CareHelpStatus } from '../../../../lib/careHelp'
import { readErrorFields } from '../../../../lib/dataErrors'

export const helpCopy = {
  title: { zh: '求助與家庭分工', id: 'Bantuan dan tugas keluarga', en: 'Help and family tasks' },
  intro: { zh: '需要協助或休息時，讓家人接力。', id: 'Minta keluarga membantu saat perlu bantuan atau istirahat.', en: 'Ask family to help when you need support or a break.' },
  create: { zh: '我需要幫忙', id: 'Saya perlu bantuan', en: 'I need help' },
  type: { zh: '需要哪種協助', id: 'Jenis bantuan', en: 'Type of help' },
  details: { zh: '需要的協助', id: 'Bantuan yang diperlukan', en: 'Help needed' },
  placeholder: { zh: '例：明天下午需要有人替班兩小時', id: 'Contoh: perlu pengganti dua jam besok sore', en: 'e.g. Someone to cover for two hours tomorrow afternoon' },
  neededAt: { zh: '希望時間（選填）', id: 'Waktu yang diinginkan (opsional)', en: 'Preferred time (optional)' },
  submit: { zh: '送出求助', id: 'Kirim permintaan', en: 'Send request' },
  close: { zh: '收起', id: 'Tutup', en: 'Close' },
  refresh: { zh: '重新讀取', id: 'Muat ulang', en: 'Refresh' },
  loading: { zh: '正在確認最新進度…', id: 'Memeriksa perkembangan terbaru…', en: 'Checking the latest progress…' },
  empty: { zh: '目前沒有待接手或處理中的求助。', id: 'Belum ada permintaan yang menunggu atau sedang ditangani.', en: 'No requests are waiting or being handled.' },
  readOnly: { zh: '你目前只有查看權限，可看進度。', id: 'Izin Anda hanya untuk melihat perkembangan.', en: 'You have view access and can follow progress.' },
  demo: { zh: '登入後，可與已獲授權的家人共同處理求助。', id: 'Masuk untuk menangani permintaan bersama keluarga yang telah diberi izin.', en: 'Sign in to handle requests with authorized family members.' },
  noNotification: { zh: '目前只在 App 內共享，未發送外部通知；送出不代表已有人接手。', id: 'Saat ini hanya dibagikan dalam aplikasi, tanpa notifikasi ke luar. Terkirim belum berarti ada yang mengambil tugas.', en: 'Shared in the app only; no external notification is sent. Sending does not mean someone has taken the task.' },
  emergency: { zh: '緊急聯絡：撥 119（台灣）', id: 'Darurat: telepon 119 (Taiwan)', en: 'Emergency: call 119 (Taiwan)' },
  emergencyHint: { zh: '緊急時立即聯絡救援，不要等待 App 回覆；台灣以外請撥當地緊急電話。', id: 'Dalam keadaan darurat, segera hubungi bantuan, jangan menunggu balasan aplikasi. Di luar Taiwan, hubungi nomor darurat setempat.', en: 'Contact emergency help immediately; do not wait for an app reply. Outside Taiwan, call the local emergency number.' },
  creator: { zh: '提出者', id: 'Peminta', en: 'Requested by' },
  assignee: { zh: '接手者', id: 'Penanggung jawab', en: 'Taken by' },
  you: { zh: '你', id: 'Anda', en: 'You' },
  formerMember: { zh: '已離開的成員', id: 'Anggota yang sudah keluar', en: 'Former member' },
  member: { zh: '成員', id: 'Anggota', en: 'Member' },
  waiting: { zh: '尚無人接手', id: 'Belum ada yang mengambil tugas', en: 'No one has taken this yet' },
  reassign: { zh: '原接手者已無法處理，請重新接手。', id: 'Penanggung jawab sebelumnya tidak lagi dapat menangani. Silakan ambil alih.', en: 'The previous assignee can no longer handle this. Please take over.' },
  note: { zh: '回覆、結果或更正說明', id: 'Balasan, hasil, atau penjelasan koreksi', en: 'Reply, outcome, or correction' },
  saveEdit: { zh: '儲存更正', id: 'Simpan koreksi', en: 'Save correction' },
  history: { zh: '操作與更正歷程', id: 'Riwayat tindakan dan koreksi', en: 'Actions and corrections' },
  closed: { zh: '已完成／已取消', id: 'Selesai / dibatalkan', en: 'Completed / cancelled' },
  saving: { zh: '正在送出，請稍候…', id: 'Sedang mengirim, mohon tunggu…', en: 'Sending, please wait…' },
  saved: { zh: '已儲存，正在更新進度。', id: 'Tersimpan, memperbarui perkembangan.', en: 'Saved. Updating progress.' },
  offline: { zh: '目前離線，無法確認進度或送出。請恢復連線後重試。', id: 'Sedang luring. Perkembangan dan pengiriman belum dapat dipastikan. Coba lagi setelah terhubung.', en: 'You are offline. Progress and sending cannot be confirmed. Reconnect and try again.' },
  unknown: { zh: '尚未確認送出結果。請用「重試這次送出」確認；不會重複建立。', id: 'Hasil pengiriman belum pasti. Gunakan “Ulangi pengiriman ini” untuk memastikan tanpa membuat duplikat.', en: 'The sending result is not confirmed. Use “Retry this submission” to confirm without creating a duplicate.' },
  retry: { zh: '重試這次送出', id: 'Ulangi pengiriman ini', en: 'Retry this submission' },
  conflict: { zh: '已有成員更新這件事，請查看最新進度後再操作。', id: 'Anggota lain telah memperbarui tugas ini. Lihat perkembangan terbaru sebelum melanjutkan.', en: 'Someone has updated this task. Check the latest progress before continuing.' },
  forbidden: { zh: '目前沒有此對象的操作權限。請重新確認授權。', id: 'Anda tidak memiliki izin untuk tindakan ini. Periksa kembali izin Anda.', en: 'You do not currently have access for this action. Please check your permissions.' },
  invalid: { zh: '請填寫協助內容或說明（最多 500 字），並確認時間。', id: 'Isi bantuan atau penjelasan (maksimal 500 karakter), lalu periksa waktunya.', en: 'Enter the help needed or an explanation (up to 500 characters), and check the time.' },
} as const satisfies Record<string, LocalizedText>

export const helpKinds: Record<CareHelpKind, LocalizedText> = {
  supplies: { zh: '補用品', id: 'Melengkapi perlengkapan', en: 'Get supplies' },
  appointment: { zh: '陪診', id: 'Mendampingi berobat', en: 'Accompany to an appointment' },
  care: { zh: '協助照護', id: 'Membantu perawatan', en: 'Help with care' },
  respite: { zh: '休息與替班', id: 'Istirahat dan pengganti', en: 'A break or shift cover' },
}
export const helpStatuses: Record<CareHelpStatus, LocalizedText> = {
  open: helpCopy.waiting,
  claimed: { zh: '處理中', id: 'Sedang ditangani', en: 'Being handled' },
  completed: { zh: '已完成', id: 'Selesai', en: 'Completed' },
  cancelled: { zh: '已取消', id: 'Dibatalkan', en: 'Cancelled' },
}
export const helpActions: Record<CareHelpAction, LocalizedText> = {
  create: helpCopy.submit,
  claim: { zh: '我來接手', id: 'Saya ambil tugas ini', en: 'I will take this' },
  release: { zh: '放回待接手', id: 'Kembalikan untuk diambil', en: 'Return for someone to take' },
  reply: { zh: '送出回覆／補充更正', id: 'Kirim balasan / koreksi tambahan', en: 'Send reply / add a correction' },
  edit: { zh: '更正需求', id: 'Koreksi permintaan', en: 'Correct request' },
  complete: { zh: '回覆並完成', id: 'Balas dan selesaikan', en: 'Reply and complete' },
  cancel: { zh: '說明並取消', id: 'Jelaskan dan batalkan', en: 'Explain and cancel' },
  reopen: { zh: '說明並重新求助', id: 'Jelaskan dan minta bantuan lagi', en: 'Explain and reopen' },
}

export function careHelpErrorText(error: unknown): LocalizedText | null {
  const { code, message } = readErrorFields(error)
  if (code === '40001') return helpCopy.conflict
  if (code === '42501') return helpCopy.forbidden
  if (code === '22023' || message === 'care_help_invalid' || message === 'care_help_note_required') return helpCopy.invalid
  return null
}
