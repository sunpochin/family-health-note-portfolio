/*
檔案用途：二次確認與執行刪除登入帳號的跳出對話框，說明病人資料保留邊界。
所在層：src/components；為帳號安全與隱私刪除對話框。
主要關聯：由 SettingsPage 載入，呼叫 delete_user_account RPC；公開政策的完整保存說明在 accountDeletionDisclosure.ts。
*/
import { useEffect, useRef, useState } from 'react'
import { ACCOUNT_DELETION_DISCLOSURE_VERSION } from '../../lib/legalConsent'
import { supabase } from '../../lib/supabase'
import { signOut } from '../../lib/auth'
import { clearSessionPhiStorage } from '../../lib/sessionPhiCleanup'
import { useI18n } from '../../lib/i18n'
import { Icon } from '../ui/Icon'

interface DeleteAccountModalProps {
  isOpen: boolean
  onClose: () => void
}

export function DeleteAccountModal({ isOpen, onClose }: DeleteAccountModalProps) {
  const { text } = useI18n()
  const [confirmInput, setConfirmInput] = useState('')
  const [status, setStatus] = useState<'idle' | 'deleting' | 'error'>('idle')
  const [errorMessage, setErrorMessage] = useState('')
  const dialogRef = useRef<HTMLDivElement>(null)
  const cancelButtonRef = useRef<HTMLButtonElement>(null)
  const previousActiveElementRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (isOpen) {
      // 繁體中文註解：先聚焦取消按鈕，避免危險動作成為對話框開啟後的意外預設操作。
      previousActiveElementRef.current = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
      const timer = window.setTimeout(() => cancelButtonRef.current?.focus(), 0)
      return () => window.clearTimeout(timer)
    }

    // 繁體中文註解：刪除確認結束或取消後回到觸發按鈕，避免焦點遺失到背景文件。
    previousActiveElementRef.current?.focus()
    previousActiveElementRef.current = null
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 繁體中文註解：刪除 RPC 執行期間不可離開對話框，避免使用者誤以為動作已取消。
        if (status === 'deleting') {
          event.preventDefault()
          return
        }
        event.preventDefault()
        onClose()
        return
      }

      if (event.key !== 'Tab' || !dialogRef.current) return
      const focusableElements = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
      ))
      const firstElement = focusableElements[0]
      const lastElement = focusableElements[focusableElements.length - 1]
      if (!firstElement || !lastElement) return
      // 繁體中文註解：aria-modal 不會自動阻擋背景 Tab，因此在文件層攔截循環焦點。
      if (event.shiftKey && (document.activeElement === firstElement || !dialogRef.current.contains(document.activeElement))) {
        event.preventDefault()
        lastElement.focus()
      } else if (!event.shiftKey && (document.activeElement === lastElement || !dialogRef.current.contains(document.activeElement))) {
        event.preventDefault()
        firstElement.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose, status])

  if (!isOpen) return null

  const isConfirmed = confirmInput.trim() === 'DELETE'

  const handleDelete = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!isConfirmed || status === 'deleting') return

    setStatus('deleting')
    setErrorMessage('')

    try {
      // 只送這個對話框實際顯示的告知版本；伺服器拒絕未看過保留契約的舊客戶端，避免依舊承諾執行新刪帳語意。
      const { error } = await supabase.rpc('delete_user_account', {
        p_displayed_disclosure_version: ACCOUNT_DELETION_DISCLOSURE_VERSION,
      })
      if (error) {
        console.error('[delete account rpc error]', error)
        setErrorMessage(text({
          id: 'Gagal menghapus akun, silakan coba lagi nanti.',
          zh: '刪除帳號失敗，請稍後再試。', en: 'Account deletion failed, please try again later.'
        }))
        setStatus('error')
        return
      }

      // 刪除成功後先同步清掉本機 PHI／離線佇列，再呼叫 signOut()，確保即使 signOut 被替換或網路中斷也不留殘餘資料。
      clearSessionPhiStorage()
      await signOut()
    } catch (err) {
      console.error('[delete account exception]', err)
      setErrorMessage(text({
        id: 'Terjadi kesalahan saat menghapus akun.',
        zh: '刪除帳號時發生錯誤。', en: 'There was an error deleting your account.'
      }))
      setStatus('error')
    }
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-account-title"
      aria-describedby="delete-account-description"
    >
      <div className="w-full max-w-sm rounded-3xl bg-white p-6 shadow-xl text-slate-900 border border-slate-100">
        <div className="flex items-center gap-3 text-red-600">
          <Icon name="alert-triangle" className="h-6 w-6 shrink-0" />
          <h2 id="delete-account-title" className="text-lg font-black tracking-tight">
            {text({ id: 'Hapus Akun', zh: '刪除帳號', en: 'Delete account' })}
          </h2>
        </div>

        <div id="delete-account-description" className="mt-3 rounded-2xl bg-red-50 p-3.5 text-xs leading-relaxed text-red-800 border border-red-200">
          <p className="font-bold">
            {text({ id: 'Tindakan ini tidak dapat dibatalkan!', zh: '此動作無法復原！', en: 'This cannot be undone.' })}
          </p>
          <p className="mt-1">{text({
            id: `Versi pemberitahuan penghapusan: ${ACCOUNT_DELETION_DISCLOSURE_VERSION}`,
            zh: `刪除告知版本：${ACCOUNT_DELETION_DISCLOSURE_VERSION}`,
            en: `Deletion notice version: ${ACCOUNT_DELETION_DISCLOSURE_VERSION}`,
          })}</p>
          {/* 無法可靠綁定作者的舊署名會保留，確認文案不能承諾所有記錄者 email 都已匿名化。 */}
          <p className="mt-1">
            {text({
              id: 'Akun, pengaturan pribadi, dan hak akses Anda akan dihapus. Catatan pasien tetap disimpan; hanya email pencatat yang dapat dihubungkan secara andal oleh sistem ke akun Anda yang diganti dengan penanda anonim. Atribusi lama yang kepemilikannya tidak dapat dipastikan tetap seperti semula. Teks bebas, riwayat, audit, serta bukti persetujuan dan pembayaran masih dapat memuat identitas. Rincian ada di Kebijakan Privasi.',
              zh: '您的帳號、個人設定與存取權限將被刪除。病人紀錄會保留；只有系統能可靠連結到您帳號的記錄者電子郵件欄位會改成匿名標記，無法確認歸屬的舊署名會保留原樣。自由文字、歷史、稽核、同意與付款證據仍可能保留身分資訊，詳見隱私權政策。', en: 'Your account, personal settings, and access rights will be deleted. Patient records are retained; only recorder email fields that the system can reliably link to your account are replaced with anonymous markers. Older attributions with uncertain ownership remain unchanged. Free text, history, audit, consent, and payment evidence may still identify you. See the Privacy Policy for details.'
            })}
          </p>
        </div>

        <form onSubmit={handleDelete} className="mt-4 space-y-4">
          <label className="block text-xs font-bold text-slate-700">
            {text({
              id: 'Ketik "DELETE" di bawah untuk mengonfirmasi:',
              zh: '請在下方輸入 "DELETE" 以確認刪除：',
             en: 'Type "DELETE" below to confirm:'
            })}
            <input
              type="text"
              required
              value={confirmInput}
              onChange={e => setConfirmInput(e.target.value)}
              placeholder="DELETE"
              className="mt-1.5 w-full rounded-xl border-2 border-control-border px-3 py-2.5 text-sm font-semibold tracking-wider placeholder:font-normal placeholder:tracking-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700"
            />
          </label>

          {errorMessage && (
            <p role="alert" className="rounded-xl bg-red-100 p-2.5 text-xs font-semibold text-red-700">
              {errorMessage}
            </p>
          )}

          <div className="flex gap-2 pt-1">
            {/* 刪除帳號不可逆；確認與取消都保留 44px，讓人能可靠地選對下一步。 */}
            <button
              ref={cancelButtonRef}
              type="button"
              disabled={status === 'deleting'}
              onClick={onClose}
              className="flex-1 min-h-11 rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-xs font-bold text-slate-700 transition active:bg-slate-100 disabled:opacity-50"
            >
              {text({ id: 'Batal', zh: '取消', en: 'Cancel' })}
            </button>

            <button
              type="submit"
              disabled={!isConfirmed || status === 'deleting'}
              className="flex-1 min-h-11 rounded-xl bg-red-600 px-3 py-2.5 text-xs font-bold text-white shadow-sm transition active:bg-red-700 disabled:opacity-40"
            >
              {status === 'deleting'
                ? text({ id: 'Menghapus…', zh: '刪除中…', en: 'Deleting...' })
                : text({ id: 'Hapus Akun', zh: '確認刪除', en: 'Delete account' })}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
