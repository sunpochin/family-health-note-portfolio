/*
檔案用途：呈現照護日已記錄事件、到期／複評待辦與可選求助來源。
所在層：care-family/handbook；各來源失敗各自標未確認，不以空清單冒充完成。
主要關聯：careHandbookSnapshot、careTimeline、careDueReminders、care-help/copy。
*/
import type { ReactNode } from 'react'
import { useI18n, type Locale, type LocalizedText } from '../../../../lib/i18n'
import type { HandbookEvent, HandbookSnapshot, HandbookSource } from '../../../../lib/careHandbookSnapshot'
import { REMINDER_TYPE_META } from '../../../../lib/careDueReminders'
import { careTimelineEventText } from '../../../../lib/careTimeline'
import { formatDoseAmountLocalized } from '../../../../lib/medication/medications'
import { medicationSlotText } from '../../../../lib/medication/medicationSchedule'
import type { MedicationChangeSnapshot, MedicationPlanSnapshot } from '../../../../types/database'
import { helpStatuses, helpKinds, helpCopy } from '../care-help/copy'
import { handbookTime } from './HandbookMedication'
import { handbookCopy as copy } from './copy'

const CHANGE_ACTION_COPY = {
  create: copy.changeCreate,
  update: copy.changeUpdate,
  deactivate: copy.changeDeactivate,
} as const satisfies Record<MedicationChangeSnapshot['action'], LocalizedText>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasSnapshotFields(snapshot: Partial<MedicationPlanSnapshot> | undefined): snapshot is Partial<MedicationPlanSnapshot> {
  return isRecord(snapshot) && Object.keys(snapshot).length > 0
}

function snapshotMedicationName(snapshot: Partial<MedicationPlanSnapshot> | undefined, locale: Locale): string | null {
  if (!isRecord(snapshot)) return null
  const name = (locale === 'zh' ? snapshot.brand_name_zh : snapshot.brand_name) || snapshot.brand_name || snapshot.generic_name
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : null
}

function formatSnapshotLine(snapshot: Partial<MedicationPlanSnapshot>, locale: Locale, text: (entry: LocalizedText) => string) {
  // 劑量與單位採事件當下的快照，不回查現行藥品目錄（與今日交班 HandoffSourceDetails 一致），
  // 避免已停用或事後修正過外觀／規格的藥品在交接手冊上變成錯誤的歷史事實。
  const name = snapshotMedicationName(snapshot, locale) ?? text(copy.unknown)
  const strength = snapshot.strength_label || (snapshot.strength_mg != null ? `${snapshot.strength_mg} mg` : text(copy.unknown))
  const dose = snapshot.dose_amount != null && snapshot.dosage_form
    ? formatDoseAmountLocalized(snapshot.dose_amount, snapshot.dosage_form, locale)
    : text(copy.unknown)
  const schedule = snapshot.as_needed
    ? text(copy.prn)
    : snapshot.schedule_slot ? text(medicationSlotText(snapshot.schedule_slot)) : text(copy.unknown)
  const status = typeof snapshot.active === 'boolean'
    ? text(snapshot.active ? copy.active : copy.inactive)
    : text(copy.unknown)
  return [
    name,
    `${text(copy.strength)}: ${strength}`,
    `${text(copy.doseAmount)}: ${dose}`,
    `${text(copy.count)}: ${snapshot.dose_count ?? text(copy.unknown)}`,
    schedule,
    status,
  ].join(' · ')
}

function HandbookEventItem({ event }: { event: HandbookEvent }) {
  const { text, locale } = useI18n()
  const snapshot = event.event_type === 'medication_change' && isRecord(event.medication_change_snapshot)
    ? event.medication_change_snapshot as unknown as Partial<MedicationChangeSnapshot>
    : null
  if (snapshot) {
    const actionLabel = snapshot.action && snapshot.action in CHANGE_ACTION_COPY
      ? CHANGE_ACTION_COPY[snapshot.action]
      : careTimelineEventText.medication_change
    const primary = snapshot.action === 'deactivate'
      ? (hasSnapshotFields(snapshot.before) ? snapshot.before : snapshot.after)
      : (hasSnapshotFields(snapshot.after) ? snapshot.after : snapshot.before)
    const secondary = snapshot.action === 'deactivate' ? snapshot.after : snapshot.before
    const medicationName = snapshotMedicationName(primary, locale)
      ?? snapshotMedicationName(secondary, locale)
      ?? text(copy.unknown)
    const reason = (typeof snapshot.reason === 'string' ? snapshot.reason.trim() : '') || event.details.trim()
    return <li>
      <p className="font-bold">{text(actionLabel)} · {medicationName}</p>
      <p>{handbookTime(event.occurred_at)} · {text(careTimelineEventText[event.event_type])}</p>
      {hasSnapshotFields(snapshot.before) && <p>{text(copy.changeBefore)}: {formatSnapshotLine(snapshot.before, locale, text)}</p>}
      {hasSnapshotFields(snapshot.after) && <p>{text(copy.changeAfter)}: {formatSnapshotLine(snapshot.after, locale, text)}</p>}
      {reason && <p className="whitespace-pre-wrap">{text(copy.changeReason)}: {reason}</p>}
    </li>
  }
  // 系統自動產生的調藥事件 title 固定為內部識別字 medication_plan_change；若缺少結構化快照，
  // 仍必須退回三語系統標題，不可把內部識別字直接印給照護者看。
  const title = event.event_type === 'medication_change' && event.title === 'medication_plan_change'
    ? text(careTimelineEventText.medication_change)
    : event.title
  return <li>
    <p className="font-bold">{title}</p>
    <p>{handbookTime(event.occurred_at)} · {text(careTimelineEventText[event.event_type])}</p>
    {event.details && <p className="whitespace-pre-wrap">{event.details}</p>}
  </li>
}

function SourceList<T>({ title, empty, source, render }: { title: LocalizedText; empty: LocalizedText; source: HandbookSource<T[]>; render: (item: T) => ReactNode }) {
  const { text } = useI18n()
  return <section className="care-handbook-section mt-3 rounded-2xl border border-slate-200 bg-white p-4 break-words">
    <h3 className="font-bold">{text(title)}</h3>
    {source.status === 'unavailable' ? <p className="mt-2 text-sm text-warn-700">{text(copy.failed)}</p>
      : source.data.length === 0 ? <p className="mt-2 text-sm text-slate-600">{text(empty)}</p>
        : <ul className="mt-2 space-y-3 text-sm">{source.data.map(render)}</ul>}
  </section>
}
export function HandbookFacts({ snapshot }: { snapshot: HandbookSnapshot }) {
  const { text } = useI18n()
  const help = snapshot.help.status === 'ready' ? { status: 'ready' as const, data: snapshot.help.data.requests.filter(request => request.status === 'open' || request.status === 'claimed') } : snapshot.help
  return <section className="mt-5" aria-label={text(copy.facts)}>
    <h2 className="text-lg font-bold">{text(copy.facts)}</h2>
    <SourceList title={copy.events} empty={copy.noEvents} source={snapshot.events} render={event => <HandbookEventItem key={event.id} event={event} />} />
    <SourceList title={copy.todos} empty={copy.noTodos} source={snapshot.reminders} render={reminder => <li key={reminder.id}>{text(REMINDER_TYPE_META[reminder.reminder_type].label)} · {reminder.due_date}{reminder.visit_department ? ` · ${reminder.visit_department}` : ''}</li>} />
    <SourceList title={copy.reassess} empty={copy.noReassess} source={snapshot.reassessments} render={event => <li key={event.id}>{event.event_type === 'medication_change' && event.title === 'medication_plan_change' ? text(careTimelineEventText.medication_change) : event.title} · {event.reassess_on}</li>} />
    <SourceList title={copy.help} empty={copy.noHelp} source={help} render={request => <li key={request.id}>
      <p className="font-bold">{text(helpKinds[request.kind])} · {text(helpStatuses[request.status])}</p>
      <p className="whitespace-pre-wrap">{request.details}</p>
      <p>{request.assignee_name ?? text(copy.unknown)}{request.needed_at ? ` · ${handbookTime(request.needed_at)}` : ''}</p>
      {request.status === 'claimed' && !request.assignee_available && <p className="font-bold text-warn-700">{text(helpCopy.reassign)}</p>}
      {request.history.filter(event => event.note).slice(-1).map(event => <p key={event.command_id} className="whitespace-pre-wrap">{event.note}</p>)}
    </li>} />
  </section>
}
