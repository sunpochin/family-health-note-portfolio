/* 檔案用途：跨分頁顯示目前病人的下一步用藥。所在層：App 殼層提示。主要關聯：useMedicationSequences、MedicationSequenceSection。 */
import { useI18n } from '../../../lib/i18n'
import { formatSequenceCountdown, sequenceCountdown } from '../../../lib/medication/medicationSequence'
import { useMedicationSequences } from '../hooks/useMedicationSequences'
import { formatMedicationLabel } from '../../../lib/medication/medications'

export function MedicationSequenceBanner({ patientId, userEmail, onOpen }: { patientId: string; userEmail: string; onOpen: () => void }) {
  const { text } = useI18n()
  const state = useMedicationSequences(patientId, userEmail)
  const runs = state.data?.runs.filter(r => r.status === 'active' && r.uses.length > 0 && r.uses.length < r.steps.length) ?? []
  const run = [...runs].sort((a, b) => Date.parse(a.next_due_at ?? '') - Date.parse(b.next_due_at ?? ''))[0]
  if (!run) return null
  const countdown = sequenceCountdown(run, state.now)
  const step = run.steps[run.uses.length]
  if (!step) return null
  const label = formatMedicationLabel(step.medication_name, step.strength_mg ?? null, step.strength_label)
  return <button type="button" className="shrink-0 border-b border-brand-200 bg-brand-50 px-4 py-3 text-left text-sm font-bold" onClick={onOpen}>
    {text({ zh: `用藥下一步：${label}`, id: `Obat berikutnya: ${label}`, en: `Next treatment: ${label}` })}
    {' · '}{countdown.state === 'waiting' ? formatSequenceCountdown(countdown.remainingSeconds) : text(countdown.state === 'ready'
      ? { zh: '設定間隔已滿，開啟核對', id: 'Jeda selesai, buka untuk memeriksa', en: 'Interval elapsed; open to check' }
      : { zh: '請連線重新確認', id: 'Hubungkan untuk memeriksa ulang', en: 'Connect to recheck' })}
  </button>
}
