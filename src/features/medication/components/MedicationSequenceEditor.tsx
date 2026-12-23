/*
檔案用途：建立經人工確認的二至三步眼用／皮膚外用藥順序。
所在層：用藥設定元件；不自動推薦分鐘數或醫囑。
主要關聯：MedicationSequenceSection、既有病人藥單與 sequence RPC。
*/
import { useState } from 'react'
import { useI18n } from '../../../lib/i18n'
import { calendarDateKey } from '../../../lib/careDay'
import { formatDoseAmountLocalized, formatMedicationLabel, type MedicationPlanView } from '../../../lib/medication/medications'
import { medicationSlotText } from '../../../lib/medication/medicationSchedule'
import { saveMedicationSequence } from '../../../lib/medication/medicationSequenceStore'
import { validateSequenceSteps, type MedicationSequence, type SequenceStep } from '../../../lib/medication/medicationSequence'

export function MedicationSequenceEditor({ patientId, plans, onSaved, onCancel }: { patientId: string; plans: MedicationPlanView[]; onSaved: () => void; onCancel: () => void }) {
  const { text, locale } = useI18n()
  const [title, setTitle] = useState('')
  const [note, setNote] = useState('')
  const [source, setSource] = useState<MedicationSequence['instruction_source']>('doctor')
  const [date, setDate] = useState(calendarDateKey())
  const [steps, setSteps] = useState([{ planId: '', dose: 1, site: '', wait: '' }, { planId: '', dose: 1, site: '', wait: '' }])
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const eligible = plans.filter(p => p.patient_id === patientId && p.active && ['eye_drop', 'eye_ointment', 'topical'].includes(p.medication.dosage_form))
  const update = (i: number, patch: Partial<typeof steps[number]>) => setSteps(current => current.map((st, j) => i === j ? { ...st, ...patch } : st))
  const field = 'mt-1 min-h-12 w-full rounded-xl border-2 border-control-border bg-white p-3 text-base'
  return <form className="mt-4 space-y-4 border-t border-slate-200 pt-4" onSubmit={async event => {
    event.preventDefault()
    const configured: SequenceStep[] = steps.map((st, i) => {
      const plan = eligible.find(p => p.id === st.planId)
      return { plan_id: st.planId, dose_number: st.dose, site: st.site, wait_minutes: i === 0 ? 0 : Number(st.wait),
        medication_name: plan?.medication.brand_name ?? '', strength_mg: plan?.medication.strength_mg, strength_label: plan?.medication.strength_label,
        dose_amount: plan?.dose_amount ?? 0, dosage_form: plan?.medication.dosage_form ?? '', as_needed: plan?.as_needed ?? false }
    })
    if (busy || !confirmed || !validateSequenceSteps(configured)) { setError(true); return }
    setBusy(true); setError(false)
    try {
      await saveMedicationSequence({ patient_id: patientId, title, instruction_source: source, instruction_note: note, confirmed_on: date, steps: configured })
      onSaved()
    } catch { setError(true) } finally { setBusy(false) }
  }}>
    <label className="block font-bold">{text({ zh: '流程名稱', id: 'Nama urutan', en: 'Sequence name' })}<input className={`${field} border-2 border-control-border`} required maxLength={120} value={title} onChange={e => setTitle(e.target.value)} /></label>
    {steps.map((st, i) => <fieldset key={i} className="rounded-xl border border-slate-300 p-3">
      <legend className="px-2 font-bold">{text({ zh: `步驟 ${i + 1}`, id: `Langkah ${i + 1}`, en: `Step ${i + 1}` })}</legend>
      <label className="block">{text({ zh: '藥品', id: 'Obat', en: 'Medication' })}<select required className={`${field} border-2 border-control-border`} value={st.planId} onChange={e => {
        const planId = e.target.value
        const slot = eligible.find(p => p.id === planId)?.schedule_slot
        setSteps(current => current.map((step, j) => j === i ? { ...step, planId, dose: 1 }
          : i === 0 && eligible.find(p => p.id === step.planId)?.schedule_slot !== slot ? { ...step, planId: '', dose: 1 } : step))
      }}>
        <option value="">{text({ zh: '請選擇眼藥水或皮膚外用藥', id: 'Pilih obat mata atau obat oles', en: 'Select eye drops or a topical treatment' })}</option>
        {eligible.filter(plan => {
          const firstPlanId = steps[0]?.planId
          return i === 0 || !firstPlanId || plan.schedule_slot === eligible.find(p => p.id === firstPlanId)?.schedule_slot
        }).map(plan => <option key={plan.id} value={plan.id}>{formatMedicationLabel(plan.medication.brand_name, plan.medication.strength_mg, plan.medication.strength_label)} · {formatDoseAmountLocalized(plan.dose_amount, plan.medication.dosage_form, locale)} · {text(medicationSlotText(plan.schedule_slot))}</option>)}
      </select></label>
      {eligible.find(p => p.id === st.planId)?.dose_count !== 1 && !eligible.find(p => p.id === st.planId)?.as_needed && st.planId && <label className="mt-3 block">{text({ zh: '本時段第幾劑', id: 'Dosis ke berapa pada jadwal ini', en: 'Dose number in this time slot' })}<select className={`${field} border-2 border-control-border`} value={st.dose} onChange={e => update(i, { dose: Number(e.target.value) })}>
        {Array.from({ length: eligible.find(p => p.id === st.planId)?.dose_count ?? 1 }, (_, n) => <option key={n} value={n + 1}>{n + 1}</option>)}
      </select></label>}
      <label className="mt-3 block">{text({ zh: '使用部位（左眼／右眼／雙眼或皮膚部位）', id: 'Bagian tubuh (mata kiri, kanan, keduanya, atau kulit)', en: 'Application site (left eye, right eye, both eyes, or skin)' })}
        <input className={`${field} border-2 border-control-border`} required maxLength={200} value={st.site} onChange={e => update(i, { site: e.target.value })} /></label>
      {i > 0 && <label className="mt-3 block">{text({ zh: '前一步使用後至少等待幾分鐘', id: 'Jeda minimum setelah langkah sebelumnya (menit)', en: 'Minimum wait after the previous step (minutes)' })}
        <input className={`${field} border-2 border-control-border`} required type="number" min={1} max={1440} step={1} inputMode="numeric" value={st.wait} onChange={e => update(i, { wait: e.target.value })} /></label>}
    </fieldset>)}
    {steps.length === 2 && <button type="button" className="min-h-12 rounded-xl border-2 border-control-border px-4 font-bold" onClick={() => setSteps([...steps, { planId: '', dose: 1, site: '', wait: '' }])}>{text({ zh: '加入第三步', id: 'Tambahkan langkah ketiga', en: 'Add a third step' })}</button>}
    {steps.length === 3 && <button type="button" className="min-h-12 px-4" onClick={() => setSteps(steps.slice(0, 2))}>{text({ zh: '移除第三步', id: 'Hapus langkah ketiga', en: 'Remove the third step' })}</button>}
    <label className="block font-bold">{text({ zh: '指示來源', id: 'Sumber petunjuk', en: 'Instruction source' })}<select className={`${field} border-2 border-control-border`} value={source} onChange={e => setSource(e.target.value as MedicationSequence['instruction_source'])}>
      <option value="doctor">{text({ zh: '醫師', id: 'Dokter', en: 'Doctor' })}</option><option value="pharmacist">{text({ zh: '藥師', id: 'Apoteker', en: 'Pharmacist' })}</option><option value="package_insert">{text({ zh: '藥袋／藥品說明', id: 'Label atau petunjuk obat', en: 'Medication label or leaflet' })}</option>
    </select></label>
    <label className="block font-bold">{text({ zh: '順序、間隔與用量的原始指示', id: 'Petunjuk asli tentang urutan, jeda, dan takaran', en: 'Original instructions for order, interval, and amount' })}<textarea className={`${field} border-2 border-control-border`} required maxLength={2000} value={note} onChange={e => setNote(e.target.value)} /></label>
    <label className="block font-bold">{text({ zh: '確認指示日期', id: 'Tanggal petunjuk dikonfirmasi', en: 'Date instructions were confirmed' })}<input className={`${field} border-2 border-control-border`} type="date" required min="2000-01-01" max={calendarDateKey()} value={date} onChange={e => setDate(e.target.value)} /></label>
    <label className="flex min-h-12 items-start gap-3"><input type="checkbox" className="mt-1 h-6 w-6 shrink-0" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} required /><span>{text({ zh: '我已核對這些藥品、部位、順序及間隔符合醫囑；需要時用藥只在本次確實需要時開始。', id: 'Saya sudah memeriksa obat, bagian tubuh, urutan, dan jeda sesuai petunjuk. Obat bila perlu hanya dimulai saat memang diperlukan.', en: 'I checked the medicines, sites, order, and intervals against the instructions. As-needed treatment is started only when needed.' })}</span></label>
    {error && <p role="alert" className="font-bold text-red-700">{text({ zh: '無法儲存。請檢查必填資料、用藥權限，以及同一劑次是否已有其他流程。', id: 'Tidak dapat menyimpan. Periksa data wajib, izin obat, dan apakah dosis ini sudah memiliki urutan lain.', en: 'Could not save. Check required fields, medication permissions, and whether this dose already belongs to another sequence.' })}</p>}
    <div className="flex gap-3"><button disabled={busy} className="min-h-12 rounded-xl bg-brand-700 px-5 font-bold text-white disabled:opacity-50">{text({ zh: '儲存流程', id: 'Simpan urutan', en: 'Save sequence' })}</button><button type="button" disabled={busy} className="min-h-12 px-4" onClick={onCancel}>{text({ zh: '取消', id: 'Batal', en: 'Cancel' })}</button></div>
  </form>
}
