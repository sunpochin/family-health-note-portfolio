/*
檔案用途：組合交接當下的原始藥單、紀錄、待辦與可選求助來源，保留每個來源的失敗狀態。
所在層：src/lib 唯讀組合層；沒有第二份藥單、健康判讀或持久快取。
主要關聯：careHandbook、medications、careTimeline、careDueReminders、careHelp。
*/
import dayjs from 'dayjs'
import { supabase } from './supabase'
import { calendarDateKey, careDateKey, careDayBounds } from './careDay'
import { readMedicationDay } from './medication/medications'
import { pendingReassessments, type CareTimelineEntry } from './careTimeline'
import type { CareDueReminder } from './careDueReminders'
import { fetchCareHelpBoard } from './careHelp'
import { readHandbookPreferences, type HandbookPreferences } from './careHandbook'
import { isDemoPatientId } from './demoData'
import { readDemoCareTimeline } from './demoStorage'

export type HandbookSource<T> = { status: 'ready'; data: T } | { status: 'unavailable' }
export type HandbookMedicationDay = Awaited<ReturnType<typeof readMedicationDay>>
export type HandbookEvent = Pick<CareTimelineEntry, 'id' | 'patient_id' | 'event_type' | 'title' | 'details' | 'occurred_at' | 'reassess_on' | 'medication_plan_change_log_id' | 'medication_change_snapshot'>
export interface HandbookSnapshot {
  preferences: HandbookPreferences; careDate: string
  medication: HandbookSource<HandbookMedicationDay>
  events: HandbookSource<HandbookEvent[]>
  reminders: HandbookSource<CareDueReminder[]>
  reassessments: HandbookSource<HandbookEvent[]>
  help: HandbookSource<Awaited<ReturnType<typeof fetchCareHelpBoard>>>
}
async function source<T>(promise: PromiseLike<T>): Promise<HandbookSource<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const data = await Promise.race([Promise.resolve(promise), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('handbook_timeout')), 15_000) })])
    return { status: 'ready', data }
  } catch { return { status: 'unavailable' } }
  finally { clearTimeout(timer) }
}
function rows<T extends { patient_id: string }>(result: { data: T[] | null; error: unknown; count: number | null }, patientId: string): T[] {
  if (result.error) throw result.error
  // PostgREST 上限可能截斷；不能把不完整清單當成「其他事項都沒有」。
  if (!result.data || result.count !== result.data.length || result.data.some(row => row.patient_id !== patientId)) throw new Error('handbook_incomplete')
  return result.data
}
// 需一併取回 medication_change_snapshot，交接手冊才能依結構化調藥事實渲染三語文字，而不是印出內部標題 medication_plan_change。
const eventColumns = 'id,patient_id,event_type,title,details,occurred_at,reassess_on,medication_plan_change_log_id,medication_change_snapshot' as const
export async function loadCareHandbook(patientId: string, userId: string, demoName?: string): Promise<HandbookSnapshot> {
  const demo = demoName !== undefined && isDemoPatientId(patientId)
  const initial = demo ? {
    patient_id: patientId, user_id: userId, patient_name: demoName, can_record: false,
    read_at: new Date().toISOString(), preferences: [],
  } satisfies HandbookPreferences : await readHandbookPreferences(patientId, userId)
  const date = careDateKey(dayjs(initial.read_at))
  const today = calendarDateKey(dayjs(initial.read_at))
  const { start, end } = careDayBounds(date)
  const timeline = demo ? readDemoCareTimeline(patientId) : []
  const medicationRead = async () => {
    const day = await readMedicationDay(patientId, date)
    if ([...day.plans, ...day.logs, ...day.prnEvents, ...day.prnAssessments].some(row => row.patient_id !== patientId)) throw new Error('handbook_invalid_scope')
    if (!demo) {
      const count = await supabase.from('medication_plans').select('id', { count: 'exact', head: true }).eq('patient_id', patientId).eq('active', true).abortSignal(AbortSignal.timeout(15_000))
      if (count.error || count.count !== day.plans.length) throw new Error('handbook_incomplete_medications')
    }
    return day
  }
  const [medication, events, reminders, reassessments, help] = await Promise.all([
    source(medicationRead()),
    source<HandbookEvent[]>(demo ? Promise.resolve(timeline.filter(e => e.occurred_at >= start.toISOString() && e.occurred_at < end.toISOString()))
      : supabase.from('care_timeline_entries').select(eventColumns, { count: 'exact' }).eq('patient_id', patientId)
        .gte('occurred_at', start.toISOString()).lt('occurred_at', end.toISOString()).order('occurred_at', { ascending: false })
        .limit(100).abortSignal(AbortSignal.timeout(15_000)).then(result => rows(result, patientId) as HandbookEvent[])),
    source(demo ? Promise.resolve([]) : supabase.from('care_due_reminders').select('*', { count: 'exact' }).eq('patient_id', patientId)
      .eq('status', 'active').lte('due_date', today).order('due_date').limit(100).abortSignal(AbortSignal.timeout(15_000))
      .then(result => rows(result, patientId) as CareDueReminder[])),
    source<HandbookEvent[]>(demo ? Promise.resolve(pendingReassessments(timeline, today))
      : supabase.from('care_timeline_entries').select(eventColumns, { count: 'exact' }).eq('patient_id', patientId)
        .not('reassess_on', 'is', null).lte('reassess_on', dayjs(today).add(7, 'day').format('YYYY-MM-DD')).order('reassess_on')
        .limit(100).abortSignal(AbortSignal.timeout(15_000)).then(result => rows(result, patientId) as HandbookEvent[])),
    demo ? Promise.resolve({ status: 'unavailable' } as const) : source(fetchCareHelpBoard(patientId, userId)),
  ])
  // 多來源讀取期間可能撤權；最後再問伺服器，不能讓早到的成功資料復活已撤銷的手冊。
  const preferences = demo ? initial : await readHandbookPreferences(patientId, userId)
  if (careDateKey(dayjs(preferences.read_at)) !== date) throw new Error('handbook_day_changed')
  return { preferences, careDate: date, medication, events, reminders, reassessments, help }
}
