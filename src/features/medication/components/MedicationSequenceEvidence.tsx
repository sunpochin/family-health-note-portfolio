/* 檔案用途：核對永久拒絕的本機使用事實並保留處理紀錄。所在層：用藥流程。主要關聯：medicationSequencePending、SequenceSection。 */
import { useEffect, useState } from 'react'
import { useI18n } from '../../../lib/i18n'
import { CARE_DAY_TIMEZONE } from '../../../lib/careDay'
import { resolveSequenceUse, type PendingSequenceUse } from '../../../lib/medication/medicationSequencePending'

export function MedicationSequenceEvidence({ items, onChanged }: { items: PendingSequenceUse[]; onChanged: () => void }) {
  const { text, locale } = useI18n()
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const visible = items.filter(item => item.status === 'review' || item.status === 'resolved')
  const reviewCount = visible.filter(item => item.status === 'review').length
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
          <p role="alert">{text({ zh: '伺服器未接受這筆使用，已停止自動重試。請先核對其他裝置與用藥紀錄，處理實際使用後填寫說明；勿重複給藥。這只解除本機待核對，不會新增或刪除伺服器用藥紀錄。', id: 'Server menolak catatan ini; percobaan otomatis dihentikan. Periksa perangkat lain dan catatan obat, tangani pemakaian sebenarnya, lalu tulis penjelasan. Jangan berikan obat lagi. Tindakan ini hanya menutup pemeriksaan lokal, tidak menambah atau menghapus catatan server.', en: 'The server rejected this record; automatic retries have stopped. Check other devices and medication records, reconcile the actual use, then describe what you did. Do not administer again. This only closes local review; it does not add or delete server medication records.' })}</p>
          <label className="block font-bold">{text({ zh: '核對結果與處理說明', id: 'Hasil pemeriksaan dan penanganan', en: 'Review result and resolution' })}<textarea required maxLength={2000} className="mt-1 min-h-20 w-full rounded-xl border-2 border-control-border p-3" value={notes[item.request_id] ?? ''} onChange={e => setNotes({ ...notes, [item.request_id]: e.target.value })} /></label>
          <button className="min-h-12 rounded-xl border-2 border-control-border px-3 font-bold">{text({ zh: '保留證據並結束本機待核對', id: 'Simpan bukti dan tutup pemeriksaan lokal', en: 'Keep evidence and close local review' })}</button>
        </form>}
    </div>)}
    {failed && <p role="alert">{text({ zh: '核對紀錄已變更或無法保存，請重新讀取後再試。', id: 'Catatan berubah atau gagal disimpan. Muat ulang lalu coba lagi.', en: 'The record changed or could not be saved. Refresh and try again.' })}</p>}
  </details>
}
