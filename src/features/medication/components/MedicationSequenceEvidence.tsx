/* 檔案用途：核對永久拒絕的本機使用事實並保留處理紀錄。所在層：用藥流程。主要關聯：medicationSequencePending、SequenceSection。 */
import { useEffect, useState } from 'react'
import { useI18n } from '../../../lib/i18n'
import { CARE_DAY_TIMEZONE } from '../../../lib/careDay'
import { HOLD_STEP_RECORDED_ELSEWHERE, resolveSequenceUse, type PendingSequenceUse } from '../../../lib/medication/medicationSequencePending'

export function MedicationSequenceEvidence({ items, onChanged }: { items: PendingSequenceUse[]; onChanged: () => void }) {
  const { text, locale } = useI18n()
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const visible = items.filter(item => item.status === 'review' || item.status === 'hold_required' || item.status === 'resolved')
  const reviewCount = visible.filter(item => item.status === 'review' || item.status === 'hold_required').length
  useEffect(() => { if (reviewCount) setExpanded(true) }, [reviewCount])
  if (!visible.length) return null
  return <details className="mt-3 rounded-xl border border-amber-500 p-3" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="min-h-12 cursor-pointer font-bold">{text({ zh: '本機使用紀錄核對', id: 'Pemeriksaan catatan pemakaian lokal', en: 'Review local actual-use records' })}</summary>
    {visible.map(item => <div key={item.request_id} className="mt-3 space-y-2 border-t border-amber-200 pt-3">
      <p className="font-bold">{item.medication_name ?? text({ zh: `流程步驟 ${item.step + 1}`, id: `Langkah ${item.step + 1}`, en: `Sequence step ${item.step + 1}` })} {item.site}</p>
      <p>{new Date(item.taken_at).toLocaleString(locale === 'zh' ? 'zh-TW' : locale === 'id' ? 'id-ID' : 'en-GB', { timeZone: CARE_DAY_TIMEZONE })}</p>
      <p className="whitespace-pre-wrap">{item.reason}</p>
      {item.status === 'resolved' ? <><p>{text({ zh: '已由此裝置核對處理；原使用證據保留。', id: 'Sudah diperiksa di perangkat ini; bukti pemakaian tetap disimpan.', en: 'Reconciled on this device; original use evidence is retained.' })}</p><p className="whitespace-pre-wrap">{item.resolution_note}</p></>
        : <form className="space-y-2" onSubmit={event => {
          event.preventDefault()
          try { resolveSequenceUse(item, notes[item.request_id] ?? ''); setFailed(false); onChanged() } catch { setFailed(true) }
        }}>
          <p role="alert">{text(item.status === 'hold_required'
            ? { zh: '此步驟的藥品有啟用中的血壓當日暫停條件（或當日暫停紀錄），必須先到下方該藥品的服藥卡片確認血壓並記錄服用（或補記實際使用），完成後此項目會轉為待核對，請確認藥卡紀錄與此筆為同一次使用後填寫說明結束。若今天依醫囑決定暫停未實際使用，請於下方填寫說明以解除本機提醒（不會新增或刪除伺服器紀錄）。', id: 'Obat pada langkah ini memiliki syarat penundaan tekanan darah aktif (atau catatan penundaan hari ini). Konfirmasikan tekanan darah dan catat pemakaian pada kartu obat di bawah (atau catat pemakaian sebenarnya); setelah itu item ini menjadi pemeriksaan, pastikan catatan kartu obat adalah pemakaian yang sama lalu tulis penjelasan. Jika hari ini obat ditunda dan tidak digunakan, tulis penjelasan di bawah untuk menutup pengingat lokal (tidak menambah atau menghapus catatan server).', en: 'The medication in this step has an active blood pressure hold condition (or an active hold record). Confirm blood pressure and record intake (or backfill actual use) on the medication card below; this item then moves to review so you can confirm the card record is the same use and add a note. If the dose was held today and not used, add a note below to close this local notice (does not add or delete server records).' }
            : item.failure_code === HOLD_STEP_RECORDED_ELSEWHERE
            // 藥卡確認與另一位照護者另外給藥在資料上無法區分，必須由人確認是否重複給藥，不可自動清除。
            ? { zh: '此步驟已有其他紀錄（可能是藥卡血壓確認或其他裝置），無法自動確認是否與這筆本機使用為同一次。請核對用藥紀錄；若為同一次請填寫說明結束，若可能重複給藥請立即依醫囑處理。不會新增或刪除伺服器紀錄。', id: 'Langkah ini sudah memiliki catatan lain (mungkin konfirmasi tekanan darah di kartu obat atau perangkat lain) dan tidak dapat dipastikan sama dengan pemakaian lokal ini. Periksa catatan obat; jika sama, tulis penjelasan untuk menutup; jika mungkin terjadi pemberian ganda, segera tangani sesuai anjuran dokter. Tidak menambah atau menghapus catatan server.', en: 'This step already has another record (possibly a blood pressure confirmation on the medication card or another device), so it cannot be confirmed as the same use as this local record. Check the medication records; if it is the same use, add a note to close; if a duplicate dose may have been given, follow medical advice immediately. Does not add or delete server records.' }
            : { zh: '伺服器未接受這筆使用，已停止自動重試。請先核對其他裝置與用藥紀錄，處理實際使用後填寫說明；勿重複給藥。這只解除本機待核對，不會新增或刪除伺服器用藥紀錄。', id: 'Server menolak catatan ini; percobaan otomatis dihentikan. Periksa perangkat lain dan catatan obat, tangani pemakaian sebenarnya, lalu tulis penjelasan. Jangan berikan obat lagi. Tindakan ini hanya menutup pemeriksaan lokal, tidak menambah atau menghapus catatan server.', en: 'The server rejected this record; automatic retries have stopped. Check other devices and medication records, reconcile the actual use, then describe what you did. Do not administer again. This only closes local review; it does not add or delete server medication records.' })}</p>
          <label className="block font-bold">{text({ zh: '核對結果與處理說明', id: 'Hasil pemeriksaan dan penanganan', en: 'Review result and resolution' })}<textarea required maxLength={2000} className="mt-1 min-h-20 w-full rounded-xl border-2 border-control-border p-3" value={notes[item.request_id] ?? ''} onChange={e => setNotes({ ...notes, [item.request_id]: e.target.value })} /></label>
          <button className="min-h-12 rounded-xl border-2 border-control-border px-3 font-bold">{text({ zh: '保留證據並結束本機待核對', id: 'Simpan bukti dan tutup pemeriksaan lokal', en: 'Keep evidence and close local review' })}</button>
        </form>}
    </div>)}
    {failed && <p role="alert">{text({ zh: '核對紀錄已變更或無法保存，請重新讀取後再試。', id: 'Catatan berubah atau gagal disimpan. Muat ulang lalu coba lagi.', en: 'The record changed or could not be saved. Refresh and try again.' })}</p>}
  </details>
}
