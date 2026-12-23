/*
檔案用途：讓交班每項事實可展開原始紀錄與版本；不推論藥物效果或醫囑落實。
所在層：today 畫面元件；只格式化已授權的來源投影。
主要關聯：TodayHandoffSummary、medicationSchedule、careTimeline、care-help/copy。
*/
import dayjs from 'dayjs'
import type { ReactNode } from 'react'
import { CARE_DAY_TIMEZONE } from '../../../lib/careDay'
import { useI18n } from '../../../lib/i18n'
import { careTimelineEventText } from '../../../lib/careTimeline'
import { medicationSlotText } from '../../../lib/medication/medicationSchedule'
import { formatDoseAmountLocalized } from '../../../lib/medication/medications'
import type { MedicationPlanSnapshot } from '../../../types/database'
import type { HandoffChange, HandoffEntry, HandoffHelp, HandoffSource } from '../../../lib/todayHandoff'
import { helpCopy, helpStatuses } from '../../care-family/components/care-help/copy'
import { handoffCopy as copy } from './handoffCopy'

export const handoffTime = (time: string) => dayjs(time).tz(CARE_DAY_TIMEZONE).format('YYYY-MM-DD HH:mm')

export function HandoffSourceSection<T>({ title, source, empty, children }: {
  title: string; source: HandoffSource<T>; empty?: string; children: ReactNode
}) {
  const { text } = useI18n()
  return <section className="space-y-2 border-t border-slate-200 pt-4">
    <h3 className="font-black">{title}</h3>
    {source.status !== 'ready' ? <p role="alert" className="text-red-800">{text(copy[source.status])}</p> : <>
      <p className="text-sm text-slate-700">{source.rows.length ? `${text(copy.recorded)} (${source.rows.length})` : empty ?? text(copy.empty)}</p>
      {source.truncated && <p role="status" className="text-amber-800">{text(copy.limited)}</p>}
      {children}
    </>}
  </section>
}

function SourceDetails({ id, version, occurredAt, recordedAt, children }: {
  id: string; version?: string | number; occurredAt?: string; recordedAt: string; children?: ReactNode
}) {
  const { text } = useI18n()
  return <details className="mt-1 text-sm">
    <summary className="min-h-11 cursor-pointer py-3 font-bold text-brand-700">{text(copy.source)}</summary>
    <div className="space-y-2 break-words rounded-xl bg-slate-50 p-3">
      <p>{text(copy.sourceId)}: {id}</p>
      <p>{version == null ? text(copy.noVersion) : `${text(copy.version)}: ${version}`}</p>
      {occurredAt && <p>{text(copy.occurred)}: {handoffTime(occurredAt)}</p>}
      <p>{text(copy.recordedAt)}: {handoffTime(recordedAt)}</p>
      {children}
    </div>
  </details>
}

function Snapshot({ value }: { value: Partial<MedicationPlanSnapshot> }) {
  const { text, locale } = useI18n()
  // 劑量單位只採該次快照，不能用今天的藥品外觀回填歷史；缺單位時明示未知。
  // dose_count 是此時段核對次數，不是每次份量；缺 dose_amount 時不可拿次數冒充。
  const amount = value.dose_amount
  const dose = amount != null && value.dosage_form ? formatDoseAmountLocalized(amount, value.dosage_form, locale) : text(copy.unknown)
  return <p>{[
    (locale === 'zh' ? value.brand_name_zh : value.brand_name) || value.brand_name || value.generic_name || text(copy.unknown),
    // 同名藥可能只改含量；漏印會把兩個不同版本顯示成一樣，仍只採歷史快照。
    `${text(copy.strength)}: ${value.strength_label || (value.strength_mg != null ? `${value.strength_mg} mg` : text(copy.unknown))}`,
    `${text(copy.dose)}: ${dose}`,
    `${text(copy.count)}: ${value.dose_count ?? text(copy.unknown)}`,
    value.as_needed ? text(copy.prn) : value.schedule_slot ? text(medicationSlotText(value.schedule_slot)) : text(copy.unknown),
    typeof value.active === 'boolean' ? text(value.active ? copy.active : copy.inactive) : text(copy.unknown),
  ].join(' · ')}</p>
}

export function HandoffChangeItem({ row }: { row: HandoffChange }) {
  const { text } = useI18n()
  return <li className="rounded-xl border border-slate-200 p-3">
    <p className="font-bold">{text(copy[row.action])} · {handoffTime(row.effective_at)}</p>
    <Snapshot value={row.after_snapshot} />
    <SourceDetails id={row.id} version={row.id} occurredAt={row.effective_at} recordedAt={row.recorded_at}>
      <p className="font-bold">{text(copy.before)}</p><Snapshot value={row.before_snapshot} />
      <p className="font-bold">{text(copy.after)}</p><Snapshot value={row.after_snapshot} />
      <p className="font-bold">{text(copy.reason)}</p><p className="whitespace-pre-wrap">{row.reason || text(copy.unknown)}</p>
    </SourceDetails>
  </li>
}

export function HandoffEntryItem({ row }: { row: HandoffEntry }) {
  const { text } = useI18n()
  return <li className="rounded-xl border border-slate-200 p-3">
    <p className="text-sm text-slate-600">{text(careTimelineEventText[row.event_type])} · {handoffTime(row.occurred_at)}</p>
    <p className="font-bold">{row.title}</p>
    {row.reassess_on && <p>{text(copy.reassess)}: {row.reassess_on}</p>}
    <SourceDetails id={row.id} occurredAt={row.occurred_at} recordedAt={row.created_at}>
      <p className="whitespace-pre-wrap">{row.details || text(copy.unknown)}</p>
    </SourceDetails>
  </li>
}

export function HandoffHelpItem({ row }: { row: HandoffHelp }) {
  const { text } = useI18n()
  return <li className="rounded-xl border border-slate-200 p-3">
    <p className="font-bold">{row.details}</p>
    <p>{text(helpCopy.creator)}: {row.creator_name || text(helpCopy.formerMember)}</p>
    <p>{text(helpStatuses[row.status])}{row.status === 'claimed' && ` · ${text(helpCopy.assignee)}: ${row.assignee_name || text(helpCopy.formerMember)}`}</p>
    {row.status === 'claimed' && !row.assignee_available && <p className="text-amber-800">{text(helpCopy.reassign)}</p>}
    <SourceDetails id={row.id} version={row.revision} recordedAt={row.updated_at} />
  </li>
}
