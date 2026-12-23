/*
檔案用途：以原始藥單與實際紀錄產生交接摘要，不把未紀錄或暫停解讀為已服用。
所在層：care-family/handbook；螢幕與紙本共用，不修改既有用藥規則。
主要關聯：medications、prnMedication、medicationHold、HandbookSnapshot。
*/
import dayjs from 'dayjs'
import { useI18n } from '../../../../lib/i18n'
import { formatDoseAmountLocalized, formatMedicationDisplayName, type MedicationPlanView } from '../../../../lib/medication/medications'
import { compareMedicationSlots, medicationSlotText } from '../../../../lib/medication/medicationSchedule'
import { medicationHoldSummary } from '../../../../lib/medication/medicationHold'
import { resolveSwallowGuidance } from '../../../../lib/medication/medicationSwallowGuidance'
import { detectInstructionConflict, instructionCodeText, sourceLabelText } from '../../../../lib/medication/medicationInstructions'
import { getPrnDailyStatus, formatPrnEffectStatus } from '../../../../lib/medication/prnMedication'
import { doseUnitLabel } from '../../../../lib/medication/prnDoseUnit'
import { INTAKE_CONFLICT_WARNING } from '../../../medication/components/MedicationIntakeGuidance'
import type { HandbookSnapshot, HandbookMedicationDay } from '../../../../lib/careHandbookSnapshot'
import { handbookCopy as copy } from './copy'
export const handbookTime = (date: string) => dayjs(date).tz('Asia/Taipei').format('YYYY-MM-DD HH:mm')

function MedicationEntry({ plan, day }: { plan: MedicationPlanView; day: HandbookMedicationDay }) {
  const { text, locale } = useI18n()
  const guidance = resolveSwallowGuidance({ officialDosageFormText: plan.medication.official_dosage_form_text, dosageForm: plan.medication.dosage_form })
  const instruction = plan.instruction
  const events = day.prnEvents.filter(e => e.plan_id === plan.id && e.status === 'active')
  const prnStatus = getPrnDailyStatus(plan.id, day.prnEvents, day.prnAssessments)
  const hold = plan.holdContext?.hold
  return <article className="care-handbook-section mt-3 rounded-2xl border border-slate-200 bg-white p-4 break-words">
    <h3 className="font-bold">{formatMedicationDisplayName(plan.medication, locale)}</h3>
    <p className="text-sm">{text(plan.as_needed ? copy.prn : medicationSlotText(plan.schedule_slot))} · {formatDoseAmountLocalized(plan.dose_amount, plan.medication.dosage_form, locale)}{plan.dose_count > 1 ? ` × ${plan.dose_count}` : ''}</p>
    <div className="mt-2 space-y-1 text-sm text-slate-600">
      <p>{text(guidance.text)}</p>
      {instruction && <>
        <p>{text(sourceLabelText(instruction.source))} · {instruction.confirmed_on}</p>
        {instruction.instruction_codes.map(code => { const label = instructionCodeText(code); return label ? <p key={code}>{text(label)}</p> : null })}
        {instruction.instruction_note && <p className="whitespace-pre-wrap">{instruction.instruction_note}</p>}
        {detectInstructionConflict(guidance.level, instruction.instruction_codes) && <p className="font-bold text-warn-700">{text(INTAKE_CONFLICT_WARNING)}</p>}
      </>}
      {plan.holdRule && <p>{text(medicationHoldSummary(plan.holdRule))} · {plan.holdRule.order_date} · {handbookTime(plan.holdRule.effective_at)} · {plan.holdRule.order_note}</p>}
      {/* 只陳述資料庫已記錄的暫停區間，不用最後血壓替接班者重新裁決。 */}
      {hold && <p className="font-bold text-warn-700">{text(copy.held)}：{handbookTime(hold.starts_at)} – {handbookTime(hold.ends_at)}。{text(copy.holdNote)}</p>}
    </div>
    <ul className="mt-3 space-y-2 text-sm">
      {plan.as_needed ? <>
        {/* 歷史單位跟著事件，不跟著後來可能更正的目錄劑型；例如毫升不能被改印成份。 */}
        {events.map(event => <li key={event.id}>{text(copy.taken)} · {handbookTime(event.taken_at)} · {event.dose_amount} {doseUnitLabel(event.dose_unit, locale)} · {text(formatPrnEffectStatus(event.effect_status))}</li>)}
        {prnStatus === 'not_assessed' && <li className="text-warn-700">{text(copy.noRecord)}</li>}
        {prnStatus === 'not_needed' && <li>{text(copy.notNeeded)}</li>}
      </> : Array.from({ length: plan.dose_count }, (_, index) => {
        const log = day.logs.find(row => row.plan_id === plan.id && row.dose_number === index + 1)
        return <li key={index} className={log ? '' : 'text-warn-700'}>{text(copy.dose)} {index + 1}：{log ? `${text(copy.taken)} · ${handbookTime(log.taken_at)}` : text(copy.noRecord)}</li>
      })}
    </ul>
  </article>
}
export function HandbookMedication({ source }: { source: HandbookSnapshot['medication'] }) {
  const { text } = useI18n()
  return <section className="mt-5" aria-label={text(copy.medication)}>
    <h2 className="text-lg font-bold">{text(copy.medication)}</h2>
    {source.status === 'unavailable' ? <p className="mt-2 text-warn-700">{text(copy.failed)}</p>
      : source.data.plans.length === 0 ? <p className="mt-2 text-sm text-slate-600">{text(copy.noMedication)}</p>
        : [...source.data.plans].sort((a, b) => Number(a.as_needed) - Number(b.as_needed) || compareMedicationSlots(a.schedule_slot, b.schedule_slot)).map(plan => <MedicationEntry key={plan.id} plan={plan} day={source.data} />)}
  </section>
}
