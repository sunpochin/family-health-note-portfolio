/*
檔案用途：顯示一輪用藥的實際紀錄、下一步倒數及補記確認表單。
所在層：用藥流程呈現元件；到時不會自動寫入使用紀錄。
主要關聯：MedicationSequenceSection、sequenceCountdown、sequence RPC。
*/
import { useRef, useState } from 'react'
import dayjs from 'dayjs'
import { useI18n } from '../../../lib/i18n'
import { CARE_DAY_TIMEZONE } from '../../../lib/careDay'
import { formatDoseAmountLocalized, formatMedicationLabel } from '../../../lib/medication/medications'
import { prnEventLocalDateTime } from '../../../lib/medication/prnMedication'
import { formatSequenceCountdown, sequenceCountdown, type SequenceRun } from '../../../lib/medication/medicationSequence'
import { cancelMedicationSequence, isMedicationHoldConfirmationRequired, recordMedicationSequenceStep } from '../../../lib/medication/medicationSequenceStore'
import type { PendingSequenceUse } from '../../../lib/medication/medicationSequencePending'

export function MedicationSequenceRunCard({ run, now, canRecord, userEmail, holdItem, onChanged }: { run: SequenceRun; now: number; canRecord: boolean; userEmail: string; holdItem?: PendingSequenceUse; onChanged: () => void }) {
  const { text, locale } = useI18n()
  const [form, setForm] = useState<{ step: number; requestId: string; time: string; reason: string; backfill: boolean } | null>(null)
  const attempt = useRef<{ id: string; actual: string; reason: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [errorKind, setErrorKind] = useState<'none' | 'generic' | 'hold_required'>('none')
  const [cancel, setCancel] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [otherDeviceRecorded, setOtherDeviceRecorded] = useState(false)
  const countdown = sequenceCountdown(run, now)
  const current = run.steps[run.uses.length]
  const showForm = form?.step === run.uses.length && run.status === 'active'
  const timeLabel = (value: string) => new Date(value).toLocaleString(locale === 'zh' ? 'zh-TW' : locale === 'id' ? 'id-ID' : 'en-GB', { timeZone: CARE_DAY_TIMEZONE, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  const open = (backfill: boolean) => {
    attempt.current = null
    setForm({ step: run.uses.length, requestId: crypto.randomUUID(), time: prnEventLocalDateTime(dayjs(Number.isFinite(now) ? now : Date.now())), reason: '', backfill })
    setErrorKind('none')
  }
  const needsReason = !!current?.as_needed || !!form?.backfill
  return <article className="space-y-3 rounded-2xl border border-slate-300 bg-white p-4" aria-label={run.title}>
    <h3 className="text-lg font-bold">{run.title}</h3>
    {otherDeviceRecorded && <p role="alert" className="font-bold text-amber-900">{text({ zh: '此步驟已由其他裝置先記錄，保留原時間。請核對是否有重複使用，勿再次給藥。', id: 'Langkah ini sudah dicatat perangkat lain; waktu aslinya dipertahankan. Periksa kemungkinan pemakaian ganda, jangan berikan obat lagi.', en: 'Another device recorded this step first; its original time is preserved. Check for possible duplicate use and do not administer again.' })}</p>}
    {run.pending && <p role="status" className="rounded-xl border border-dashed border-amber-600 p-3 font-bold text-amber-900">{text({ zh: '實際使用已存在此裝置，等待同步。其他裝置尚未確認，背景提醒尚未排定；請勿重複給藥。', id: 'Pemakaian tersimpan di perangkat ini, menunggu sinkronisasi. Perangkat lain belum terkonfirmasi dan pengingat latar belum dijadwalkan. Jangan berikan obat lagi.', en: 'Actual use is saved on this device, awaiting sync. Other devices have not confirmed it and background reminders are not scheduled. Do not administer again.' })}</p>}
    {run.holdConfirmationRequired && <p role="alert" className="rounded-xl border border-amber-600 bg-amber-50 p-3 font-bold text-amber-950">{text({ zh: '此步驟的藥品目前有啟用中的血壓當日暫停條件（或當日暫停紀錄），無法直接從流程卡寫入。請先到下方該藥品的服藥卡片確認血壓並記錄服用（或補記已實際使用）；確認後流程會更新，並請於「本機使用紀錄核對」確認是否為同一次使用，請勿重複給藥。', id: 'Obat pada langkah ini memiliki syarat penundaan tekanan darah aktif (atau catatan penundaan hari ini) dan tidak dapat dicatat langsung dari kartu urutan. Konfirmasikan tekanan darah lalu catat pemakaian pada kartu obat di bawah (atau catat pemakaian sebenarnya); urutan akan diperbarui, lalu pastikan di pemeriksaan catatan lokal bahwa itu pemakaian yang sama. Jangan berikan obat lagi.', en: 'The medication in this step has an active blood pressure hold condition (or an active hold record) and cannot be logged directly from the sequence card. Confirm blood pressure and record intake (or backfill actual use) on the medication card below; the sequence will then update and you will confirm in local record review that it is the same use. Do not administer again.' })}</p>}
    <ol className="space-y-3">
      {run.steps.map((step, i) => <li key={`${step.plan_id}:${i}`} className="border-l-4 border-slate-200 pl-3">
        <p className="font-bold">{i + 1}. {formatMedicationLabel(step.medication_name, step.strength_mg ?? null, step.strength_label)}</p>
        {!step.as_needed && <p>{text({ zh: `本時段第 ${step.dose_number} 劑`, id: `Dosis ke-${step.dose_number} pada jadwal ini`, en: `Dose ${step.dose_number} in this time slot` })}</p>}
        <p>{step.site} · {formatDoseAmountLocalized(step.dose_amount, step.dosage_form, locale)}</p>
        {run.uses[i] && <>
          <p className="text-sm text-emerald-800">{text({ zh: '已使用', id: 'Sudah digunakan', en: 'Recorded as used' })} · <time dateTime={run.uses[i].taken_at}>{timeLabel(run.uses[i].taken_at)}</time></p>
          <p className="break-all text-xs text-slate-600">{run.uses[i].recorded_by}</p>
          {run.uses[i].interval_not_met && <p className="font-bold text-amber-900">{text({ zh: '實際使用未滿設定間隔，請核對醫囑。', id: 'Pemakaian terjadi sebelum jeda yang diatur. Periksa petunjuk.', en: 'Used before the configured interval elapsed. Check the instructions.' })}</p>}
        </>}
      </li>)}
    </ol>
    {run.status === 'active' && current && <div className="rounded-xl bg-brand-50 p-3">
      <p className="font-bold">{text({ zh: `下一步：${current.medication_name}`, id: `Langkah berikutnya: ${current.medication_name}`, en: `Next step: ${current.medication_name}` })}</p>
      {run.next_due_at && <p className="text-sm">{text({ zh: `設定間隔 ${current.wait_minutes} 分鐘；${timeLabel(run.next_due_at)} 起間隔已滿`, id: `Jeda ${current.wait_minutes} menit; selesai pada ${timeLabel(run.next_due_at)}`, en: `Configured interval: ${current.wait_minutes} minutes; elapsed at ${timeLabel(run.next_due_at)}` })}</p>}
      {countdown.state === 'waiting' && <p className="mt-1 text-3xl font-black tabular-nums" aria-label={text({ zh: '剩餘等待時間', id: 'Sisa waktu tunggu', en: 'Remaining wait' })}>{formatSequenceCountdown(countdown.remainingSeconds)}</p>}
      {countdown.state === 'ready' && <p role="status" className="font-bold">{text(run.uses.length ? { zh: '設定間隔已滿，請核對下一步用藥指示。', id: 'Jeda sudah selesai. Periksa petunjuk langkah berikutnya.', en: 'The configured interval has elapsed. Check the next-step instructions.' } : { zh: '實際使用第一種後，再確認記錄。', id: 'Konfirmasikan setelah benar-benar menggunakan obat pertama.', en: 'Confirm after actually using the first treatment.' })}</p>}
      {countdown.state === 'unverified' && <p role="status">{text({ zh: '目前進度尚未重新確認，請連線刷新。', id: 'Kemajuan belum dikonfirmasi ulang. Hubungkan lalu muat ulang.', en: 'Current progress has not been rechecked. Connect and refresh.' })}</p>}
      <p className="mt-2 text-sm">{text(run.notification_ready
        ? { zh: '已選擇個人管道提醒；背景送達可能延遲，仍請回 App 核對最新進度。', id: 'Pengingat pribadi dipilih. Pengiriman dapat terlambat; periksa kemajuan terbaru di aplikasi.', en: 'Personal reminders are selected. Delivery may be delayed; check current progress in the app.' }
        : { zh: '僅 App 內倒數；尚未選擇提醒，或管道／通知資格未就緒。', id: 'Hitung mundur hanya di aplikasi. Pengingat belum dipilih, atau saluran/kelayakan belum siap.', en: 'In-app countdown only. Reminders are not selected, or the channel/eligibility is not ready.' })}</p>
      {canRecord && !run.pending && <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={busy || countdown.state !== 'ready'} className="min-h-12 rounded-xl bg-brand-700 px-4 font-bold text-white disabled:opacity-40" onClick={() => open(false)}>{text({ zh: '確認實際已使用', id: 'Konfirmasi sudah digunakan', en: 'Confirm actual use' })}</button>
        <button type="button" disabled={busy} className="min-h-12 rounded-xl border-2 border-control-border px-3" onClick={() => open(true)}>{text({ zh: '補記實際使用', id: 'Catat pemakaian sebelumnya', en: 'Record earlier actual use' })}</button>
      </div>}
    </div>}
    {run.status === 'completed' && <p role="status" className="font-bold text-emerald-800">{text({ zh: '本次流程已完成', id: 'Urutan kali ini selesai', en: 'This sequence is complete' })}</p>}
    {run.status === 'cancelled' && <p>{text({ zh: '本次流程已停止，已用藥紀錄保留。', id: 'Urutan dihentikan. Catatan pemakaian tetap disimpan.', en: 'This sequence was stopped. Actual-use records are preserved.' })}</p>}
    {run.status === 'review' && <p role="alert" className="font-bold text-amber-900">{text({ zh: '藥單或原始紀錄已變更，流程已暫停。請核對用藥紀錄及醫囑後再設定新流程。', id: 'Daftar obat atau catatan asal berubah. Urutan dijeda. Periksa catatan dan petunjuk sebelum membuat urutan baru.', en: 'The medication plan or a source record changed. The sequence is paused. Check the records and instructions before configuring a new sequence.' })}</p>}
    {showForm && form && current && <form className="space-y-3 rounded-xl border-2 border-brand-700 p-3" onSubmit={async event => {
      event.preventDefault()
      if (busy) return
      setBusy(true); setErrorKind('none')
      // 重試保留同一請求及實際時間，避免回應遺失時再給一次 PRN。
      try {
        if (!attempt.current) attempt.current = { id: form.requestId, actual: form.backfill ? dayjs.tz(form.time, CARE_DAY_TIMEZONE).toISOString() : new Date(now).toISOString(), reason: form.reason }
        const savedId = await recordMedicationSequenceStep(run.patient_id, run.id, form.step, attempt.current.id, attempt.current.actual, attempt.current.reason, userEmail, { medication_name: formatMedicationLabel(current.medication_name, current.strength_mg ?? null, current.strength_label), site: current.site })
        // 停用暫停規則後於卡片重試會沿用先前已存的 holdItem.request_id，不能誤報成其他裝置先記錄。
        const expectedRequestId = holdItem?.request_id ?? attempt.current.id
        setOtherDeviceRecorded(savedId !== expectedRequestId)
        setForm(null); attempt.current = null; onChanged()
      } catch (err) { setErrorKind(isMedicationHoldConfirmationRequired(err) ? 'hold_required' : 'generic'); onChanged() } finally { setBusy(false) }
    }}>
      <p className="font-bold">{current.medication_name} · {current.site}</p>
      <p>{text({ zh: '確認上述部位均已完成使用。', id: 'Pastikan pemakaian pada semua bagian di atas sudah selesai.', en: 'Confirm use has finished at every site listed above.' })}</p>
      {form.backfill && <label className="block">{text({ zh: '實際使用時間（台北時間）', id: 'Waktu pemakaian sebenarnya (Taipei)', en: 'Actual time used (Taipei time)' })}<input className="mt-1 min-h-12 w-full rounded-xl border-2 border-control-border p-2" type="datetime-local" required value={form.time} disabled={busy || !!attempt.current} onChange={e => setForm({ ...form, time: e.target.value })} /></label>}
      {(needsReason || form.backfill) && <label className="block">{text({ zh: '使用原因／補記說明（若提前使用請說明）', id: 'Alasan pemakaian/catatan (jelaskan jika digunakan lebih awal)', en: 'Reason for use / recording note (explain early use)' })}<textarea required maxLength={2000} className="mt-1 min-h-20 w-full rounded-xl border-2 border-control-border p-2" value={form.reason} disabled={busy || !!attempt.current} onChange={e => setForm({ ...form, reason: e.target.value })} /></label>}
      {errorKind === 'hold_required' && <p role="alert" className="font-bold text-amber-900">{text({ zh: '此藥品需要血壓暫停確認，尚未寫入伺服器。請先到下方該藥品的服藥卡片完成確認或補記實際使用，勿重複給藥。', id: 'Obat ini memerlukan konfirmasi penundaan tekanan darah dan belum tersimpan di server. Konfirmasikan atau catat pemakaian sebenarnya pada kartu obat di bawah; jangan berikan obat lagi.', en: 'This medication requires blood pressure hold confirmation and was not saved to the server. Confirm or backfill actual use on the medication card below; do not administer again.' })}</p>}
      {errorKind === 'generic' && <p role="alert" className="font-bold text-red-700">{text({ zh: '尚未確認儲存結果。請勿再次給藥；先刷新進度，再以相同內容重試。', id: 'Hasil penyimpanan belum terkonfirmasi. Jangan berikan obat lagi; muat ulang kemajuan lalu coba kembali dengan data yang sama.', en: 'The save result is not confirmed. Do not administer again; refresh progress, then retry the same record.' })}</p>}
      <div className="flex gap-3"><button disabled={busy || !Number.isFinite(now)} className="min-h-12 rounded-xl bg-brand-700 px-4 font-bold text-white disabled:opacity-40">{text({ zh: '儲存使用紀錄', id: 'Simpan catatan pemakaian', en: 'Save actual-use record' })}</button><button type="button" disabled={busy} className="min-h-12 px-3" onClick={() => setForm(null)}>{text({ zh: '關閉', id: 'Tutup', en: 'Close' })}</button></div>
    </form>}
    {canRecord && ['active', 'review'].includes(run.status) && <button type="button" className="min-h-12 px-2 text-sm underline" onClick={() => setCancel(!cancel)}>{text({ zh: '停止本次流程', id: 'Hentikan urutan ini', en: 'Stop this sequence' })}</button>}
    {cancel && <form className="space-y-2" onSubmit={async e => {
      e.preventDefault(); if (busy) return; setBusy(true)
      try { await cancelMedicationSequence(run.patient_id, run.id, null, cancelReason); setCancel(false); onChanged() } catch { setErrorKind('generic') } finally { setBusy(false) }
    }}><label className="block">{text({ zh: '停止原因（保留已使用紀錄）', id: 'Alasan berhenti (catatan tetap disimpan)', en: 'Reason for stopping (records are preserved)' })}<input required maxLength={2000} className="mt-1 min-h-12 w-full rounded-xl border-2 border-control-border p-2" value={cancelReason} onChange={e => setCancelReason(e.target.value)} /></label><button disabled={busy} className="min-h-12 rounded-xl border-2 border-control-border px-4">{text({ zh: '確認停止', id: 'Konfirmasi berhenti', en: 'Confirm stop' })}</button></form>}
  </article>
}
