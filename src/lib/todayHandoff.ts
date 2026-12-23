/*
檔案用途：讀取今日交班需要的最小來源投影，不建立第二份健康快照。
所在層：src/lib 唯讀資料層；逐來源保留失敗／權限與截斷資訊。
主要關聯：useTodayHandoff、careDay、care_help_board、today-handoff-summary.md。
*/
import { supabase } from './supabase'
import { careDayBounds } from './careDay'
import { isPermissionError } from './dataErrors'
import { fetchCareHelpBoard, type CareHelpRequest } from './careHelp'
import type { CareTimelineEntry } from './careTimeline'
import type { MedicationPlanChangeLogView } from './medication/medications'

export const HANDOFF_LIMIT = 100
export type HandoffSource<T> = { status: 'ready' | 'error' | 'forbidden'; rows: T[]; truncated: boolean }
export type HandoffChange = Pick<MedicationPlanChangeLogView, 'id' | 'patient_id' | 'action' | 'before_snapshot' | 'after_snapshot' | 'recorded_at' | 'effective_at' | 'reason'>
export type HandoffEntry = Pick<CareTimelineEntry, 'id' | 'patient_id' | 'event_type' | 'title' | 'details' | 'occurred_at' | 'created_at' | 'reassess_on' | 'medication_plan_change_log_id'>
export type HandoffHelp = Pick<CareHelpRequest, 'id' | 'patient_id' | 'details' | 'status' | 'creator_name' | 'assignee_name' | 'assignee_available' | 'revision' | 'updated_at'>
export interface TodayHandoff {
  patientId: string; userId: string; careDate: string; checkedAt: string
  changes: HandoffSource<HandoffChange>
  entries: HandoffSource<HandoffEntry>
  help: HandoffSource<HandoffHelp>
}

function denied(): never { throw { code: '42501' } }

async function confirmAccess(patientId: string, userId: string) {
  if (!patientId || !userId) denied()
  const { data, error } = await supabase.from('care_access').select('patient_id, user_id')
    .eq('patient_id', patientId).eq('user_id', userId).abortSignal(AbortSignal.timeout(15_000)).maybeSingle()
  if (error) throw error
  // RLS 的空結果不等於「今天沒有紀錄」；先明確確認授權才可顯示空狀態。
  if (!data || data.patient_id !== patientId || data.user_id !== userId) denied()
}

async function source<T extends { patient_id: string }>(patientId: string, read: () => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<HandoffSource<T>> {
  try {
    const { data, error } = await read()
    if (error) throw error
    if (!Array.isArray(data) || data.some(row => row.patient_id !== patientId)) throw new Error('handoff_scope_mismatch')
    return { status: 'ready', rows: data.slice(0, HANDOFF_LIMIT), truncated: data.length > HANDOFF_LIMIT }
  } catch (error) {
    // 不印健康內容或後端錯誤；每個來源獨立失敗，其他成功來源仍可明確標示。
    return { status: isPermissionError(error) ? 'forbidden' : 'error', rows: [], truncated: false }
  }
}

export async function readTodayHandoff(patientId: string, userId: string, careDate: string): Promise<TodayHandoff> {
  const { start, end } = careDayBounds(careDate)
  await confirmAccess(patientId, userId)
  const [changes, entries, help] = await Promise.all([
    source<HandoffChange>(patientId, () => supabase.from('medication_plan_change_logs')
      .select('id, patient_id, action, before_snapshot, after_snapshot, recorded_at, effective_at, reason')
      .eq('patient_id', patientId).gte('effective_at', start.toISOString()).lt('effective_at', end.toISOString())
      .order('effective_at', { ascending: false }).order('id').limit(HANDOFF_LIMIT + 1).abortSignal(AbortSignal.timeout(15_000))),
    source<HandoffEntry>(patientId, () => supabase.from('care_timeline_entries')
      .select('id, patient_id, event_type, title, details, occurred_at, created_at, reassess_on, medication_plan_change_log_id')
      .eq('patient_id', patientId).is('medication_plan_change_log_id', null)
      .gte('occurred_at', start.toISOString()).lt('occurred_at', end.toISOString())
      .order('occurred_at', { ascending: false }).order('id').limit(HANDOFF_LIMIT + 1).abortSignal(AbortSignal.timeout(15_000))),
    source<HandoffHelp>(patientId, async () => {
      const board = await fetchCareHelpBoard(patientId, userId)
      // 求助使用現在的進度；完成與取消不再列為待辦，不把歷史自由文字複製進摘要狀態。
      const data = board.requests.filter(row => row.status === 'open' || row.status === 'claimed')
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
        .map(({ id, patient_id, details, status, creator_name, assignee_name, assignee_available, revision, updated_at }) =>
          ({ id, patient_id, details, status, creator_name, assignee_name, assignee_available, revision, updated_at }))
      return { data, error: null }
    }),
  ])
  // 查詢期間可能撤權；最後一次查核失敗時不交付任何已讀回的健康資料。
  await confirmAccess(patientId, userId)
  return { patientId, userId, careDate, checkedAt: new Date().toISOString(), changes, entries, help }
}
