/*
檔案用途：依排藥／服藥打卡分頁呈現順序設定或當日流程。
所在層：用藥功能元件；沿用病人授權及既有藥單。
主要關聯：MedicationPage、SequenceEditor／RunCard、useMedicationSequences。
*/
import { useRef, useState } from 'react'
import dayjs from 'dayjs'
import { useI18n } from '../../../lib/i18n'
import { careDateKey } from '../../../lib/careDay'
import { isDemoMode } from '../../../lib/demoStorage'
import { formatMedicationLabel, type MedicationPlanView } from '../../../lib/medication/medications'
import { beginMedicationSequence, cancelMedicationSequence } from '../../../lib/medication/medicationSequenceStore'
import { useMedicationSequences } from '../hooks/useMedicationSequences'
import { MedicationSequenceEditor } from './MedicationSequenceEditor'
import { MedicationSequenceRunCard } from './MedicationSequenceRunCard'
import { MedicationSequenceEvidence } from './MedicationSequenceEvidence'

export function MedicationSequenceSection({ mode, patientId, userEmail, plans, onChanged }: { mode: 'manage' | 'today'; patientId: string; userEmail: string; plans: MedicationPlanView[]; onChanged: () => void }) {
  const { text, locale } = useI18n()
  const state = useMedicationSequences(patientId, userEmail)
  const [editing, setEditing] = useState(false)
  const [notify, setNotify] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(false)
  const starts = useRef(new Map<string, string>())
  const active = useRef(patientId)
  active.current = patientId
  const changed = () => { void state.refresh(); onChanged() }
  const careDate = Number.isFinite(state.now) ? careDateKey(dayjs(state.now)) : careDateKey()
  const currentRuns = state.data?.runs.filter(r => r.status === 'active' || r.status === 'review' || r.care_date === careDate) ?? []
  // 設定是排藥工作；打卡只呈現本次使用，避免長輩在操作時誤觸停用或重新設定。
  const managing = mode === 'manage'
  const availableSequences = state.data?.sequences.filter(sequence => managing || !currentRuns.some(run => run.sequence_id === sequence.id)) ?? []
  return <section className="rounded-3xl border border-slate-300 bg-white p-4" aria-labelledby="medication-sequences-title">
    <h2 id="medication-sequences-title" className="text-xl font-black">{text({ zh: '用藥順序與間隔', id: 'Urutan dan jeda obat', en: 'Medication order and intervals' })}</h2>
    <p className="mt-2 text-base leading-7 text-slate-700">{text(managing
      ? { zh: '依醫囑設定先用哪一種、每一步要等多久。儲存後，到「服藥打卡」開始使用並查看倒數。', id: 'Atur obat yang digunakan lebih dahulu dan jeda tiap langkah sesuai petunjuk. Setelah disimpan, buka “Catat obat” untuk mulai dan melihat hitung mundur.', en: 'Set the order and each interval from your instructions. After saving, go to “Log Doses” to start and view the countdown.' }
      : { zh: '依已設定的順序使用。實際用完第一種並確認後才開始等待；到時仍需確認下一種已使用。', id: 'Ikuti urutan yang sudah diatur. Jeda dimulai setelah pemakaian obat pertama dikonfirmasi; obat berikutnya tetap perlu dikonfirmasi setelah digunakan.', en: 'Follow the configured order. Waiting starts after confirming actual use of the first medicine; confirm the next medicine only after using it.' })}</p>
    {!managing && state.pendingCount > 0 && <div role="status" className="mt-3 rounded-xl border border-amber-500 bg-amber-50 p-3"><p>{text({ zh: `${state.pendingCount} 筆實際使用等待同步或核對。請勿重複給藥；連線後會以原時間重試。`, id: `${state.pendingCount} catatan pemakaian menunggu sinkronisasi atau pemeriksaan. Jangan berikan obat lagi; waktu asli dipakai saat mencoba kembali.`, en: `${state.pendingCount} actual-use records await sync or review. Do not administer again; retries preserve the original time.` })}</p><button type="button" className="min-h-12 px-3 underline" onClick={() => void state.refresh()}>{text({ zh: '現在同步並核對', id: 'Sinkronkan dan periksa sekarang', en: 'Sync and recheck now' })}</button></div>}
    {!managing && state.holdRequiredCount > 0 && <div role="alert" className="mt-3 rounded-xl border border-amber-600 bg-amber-50 p-3 font-bold text-amber-950"><p>{text({ zh: `${state.holdRequiredCount} 筆步驟需先在下方服藥卡片完成血壓暫停確認或補記實際使用；確認後本區會自動更新，請勿重複給藥。`, id: `${state.holdRequiredCount} langkah memerlukan konfirmasi penundaan tekanan darah atau pencatatan pemakaian pada kartu obat di bawah; bagian ini diperbarui otomatis setelah selesai. Jangan berikan obat lagi.`, en: `${state.holdRequiredCount} steps require blood pressure hold confirmation or actual-use backfill on the medication card below; this section updates automatically once confirmed. Do not administer again.` })}</p><button type="button" className="min-h-12 px-3 font-normal underline" onClick={() => void state.refresh()}>{text({ zh: '重新確認進度', id: 'Periksa ulang kemajuan', en: 'Recheck progress' })}</button></div>}
    {state.loading && <p role="status" className="mt-3">{text({ zh: '正在讀取流程…', id: 'Memuat urutan…', en: 'Loading sequences…' })}</p>}
    {!managing && <MedicationSequenceEvidence key={`${userEmail}:${patientId}`} items={state.evidence} onChanged={changed} />}
    {state.error && <div role="alert" className="mt-3 rounded-xl bg-amber-50 p-3"><p>{text({ zh: '目前無法確認流程。請檢查連線；若此環境尚未啟用功能，需先更新資料庫服務。', id: 'Urutan belum dapat dikonfirmasi. Periksa koneksi; jika fitur belum aktif di lingkungan ini, layanan basis data perlu diperbarui.', en: 'Sequences cannot be confirmed. Check your connection; if this environment has not enabled the feature, its database service needs updating.' })}</p><button type="button" className="mt-2 min-h-12 rounded-xl border-2 border-control-border px-4" onClick={() => void state.refresh()}>{text({ zh: '重新確認進度', id: 'Periksa ulang kemajuan', en: 'Recheck progress' })}</button></div>}
    {!managing && <div className="mt-4 space-y-3">{currentRuns.map(run => <MedicationSequenceRunCard key={run.id} run={run} now={state.now} userEmail={userEmail} canRecord={state.data?.can_record === true} holdItem={state.evidence.find(item => item.run_id === run.id && item.step === run.uses.length && item.status === 'hold_required')} onChanged={changed} />)}</div>}
    {state.data && !state.error && <>
      {!managing && availableSequences.length > 0 && state.data.can_record && <label className="mt-4 flex min-h-12 items-start gap-3"><input type="checkbox" className="mt-1 h-6 w-6 shrink-0" checked={notify} disabled={isDemoMode()} onChange={e => setNotify(e.target.checked)} /><span>{text({ zh: '本次開始時，選用我的 Telegram／LINE 到時提醒（需管道綁定及通知資格；展示模式不發送）。', id: 'Saat mulai, pilih pengingat Telegram/LINE saya (memerlukan saluran tertaut dan kelayakan; demo tidak mengirim pesan).', en: 'When starting, request reminders through my Telegram/LINE (requires a linked channel and notification eligibility; demo sends no messages).' })}</span></label>}
      {availableSequences.map(sequence => {
        const used = state.data?.runs.some(r => r.sequence_id === sequence.id && r.care_date === careDate)
        const startKey = `${sequence.id}:${careDate}`
        return <details key={sequence.id} open={!managing} className="mt-4 rounded-xl border border-slate-300 p-3">
          <summary className="min-h-12 cursor-pointer font-bold">{sequence.title}</summary>
          <p className="whitespace-pre-wrap text-sm">{sequence.instruction_note}</p>
          <p className="mt-2 text-sm">{text({ zh: `指示確認日期：${sequence.confirmed_on}`, id: `Petunjuk dikonfirmasi: ${sequence.confirmed_on}`, en: `Instructions confirmed: ${sequence.confirmed_on}` })}</p>
          {sequence.steps.map((st, i) => <p key={i} className="mt-2">{i + 1}. {formatMedicationLabel(st.medication_name, st.strength_mg ?? null, st.strength_label)} · {st.site}{!st.as_needed && text({ zh: ` · 本時段第 ${st.dose_number} 劑`, id: ` · dosis ke-${st.dose_number}`, en: ` · dose ${st.dose_number} in this time slot` })}{i > 0 ? text({ zh: ` · 等待 ${st.wait_minutes} 分鐘`, id: ` · tunggu ${st.wait_minutes} menit`, en: ` · wait ${st.wait_minutes} minutes` }) : ''}</p>)}
          <div className="mt-3 flex flex-wrap gap-2">
            {!managing && state.data?.can_record && <button type="button" disabled={!!busy || used || !state.trusted} className="min-h-12 rounded-xl bg-brand-700 px-4 font-bold text-white disabled:opacity-40" onClick={async () => {
              if (busy) return
              const owner = patientId
              setBusy(sequence.id); setError(false)
              if (!starts.current.has(startKey)) starts.current.set(startKey, crypto.randomUUID())
              try { await beginMedicationSequence(patientId, sequence.id, starts.current.get(startKey)!, notify, locale); if (active.current === owner) changed() }
              catch { if (active.current === owner) { setError(true); void state.refresh() } }
              finally { if (active.current === owner) setBusy('') }
            }}>{text(used ? { zh: '本時段今天已有流程', id: 'Urutan jadwal ini sudah dibuat hari ini', en: 'This time slot already has a sequence today' } : { zh: '開始本次流程', id: 'Mulai urutan ini', en: 'Start this sequence' })}</button>}
            {managing && state.data?.can_manage && <button type="button" disabled={!!busy} className="min-h-12 px-3 text-sm underline" onClick={async () => {
              setBusy(sequence.id); setError(false)
              try { await cancelMedicationSequence(patientId, null, sequence.id, 'Sequence deactivated'); changed() } catch { setError(true) } finally { setBusy('') }
            }}>{text({ zh: '停用此設定並停止進行中的流程', id: 'Nonaktifkan pengaturan dan hentikan urutan berjalan', en: 'Deactivate these settings and stop active sequences' })}</button>}
          </div>
        </details>
      })}
      {state.data.sequences.length === 0 && (managing || currentRuns.length === 0) && <p className="mt-3">{text({ zh: '尚未設定用藥順序。請由有排藥權限的照護者到「排藥」加入藥品，並依醫囑設定順序與間隔。', id: 'Belum ada urutan obat. Pengasuh yang berwenang mengatur obat dapat menambahkan obat serta mengatur urutan dan jeda sesuai petunjuk di “Atur obat”.', en: 'No sequences configured. A caregiver with medication management access can add medicines and set their order and intervals in “Manage Schedule”.' })}</p>}
      {managing && state.data.can_manage && !editing && <button type="button" className="mt-4 min-h-12 rounded-xl border-2 border-control-border px-4 font-bold" onClick={() => setEditing(true)}>{text({ zh: '新增用藥順序', id: 'Tambahkan urutan obat', en: 'Add a medication sequence' })}</button>}
      {managing && editing && state.data.can_manage && <MedicationSequenceEditor key={patientId} patientId={patientId} plans={plans} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); changed() }} />}
    </>}
    {error && <p role="alert" className="mt-3 font-bold text-red-700">{text({ zh: '操作結果尚未確認，請刷新進度後再試；不要因此重複用藥。', id: 'Hasil belum terkonfirmasi. Muat ulang kemajuan sebelum mencoba lagi; jangan mengulangi pemberian obat.', en: 'The result is not confirmed. Refresh progress before retrying; do not administer another dose because of this error.' })}</p>}
  </section>
}
