/*
檔案用途：集中黑血觀察的三語選項、驗證與病人級存取；不提供診斷或把缺資料判為沒有。
所在層：src/lib 資料轉接層；正式紀錄交由 Supabase RLS，Demo 只使用共用本機狀態。
主要關聯：StoolBloodPage、stool_blood_records、demoStorage/store 與 dailyCareModules。
*/
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import type { StoolBloodObservation, StoolBloodRecord } from '../types/database'
import type { LocalizedText } from './i18n'
import { supabase } from './supabase'
import { isDemoMode, isPersistenceFailed, loadState, saveState } from './demoStorage/store'
import { TZ } from './timezone'

dayjs.extend(utc)
dayjs.extend(timezone)

export const STOOL_BLOOD_LABEL: LocalizedText = { zh: '大便是否有黑血', id: 'Apakah ada darah kehitaman pada tinja', en: 'Dark blood in stool' }
export const STOOL_BLOOD_OPTIONS: Record<StoolBloodObservation, LocalizedText> = {
  yes: { zh: '有', id: 'Ada', en: 'Yes' },
  no: { zh: '沒有', id: 'Tidak ada', en: 'No' },
  uncertain: { zh: '不確定', id: 'Tidak yakin', en: 'Unsure' },
}

export function stoolBloodTimeInput(): string {
  return dayjs().tz(TZ).format('YYYY-MM-DDTHH:mm')
}

export function stoolBloodTimeIso(value: string): string {
  // datetime-local 不含時區，固定用台北照護時間；round-trip 擋掉 2/30 這類被日期函式自動進位的輸入。
  const parsed = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? dayjs.tz(value, TZ) : null
  if (!parsed?.isValid() || parsed.format('YYYY-MM-DDTHH:mm') !== value) throw new Error('invalid_stool_blood_time')
  return parsed.toISOString()
}

export async function listStoolBloodRecords(patientId: string): Promise<StoolBloodRecord[]> {
  if (!patientId) throw new Error('missing_patient')
  if (isDemoMode()) return (loadState().stoolBloodRecords ?? [])
    .filter(record => record.patient_id === patientId)
    .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at))
    .slice(0, 30)
  const { data, error } = await supabase.from('stool_blood_records').select('*')
    .eq('patient_id', patientId).order('occurred_at', { ascending: false }).limit(30)
  if (error) throw error
  return (data ?? []) as StoolBloodRecord[]
}

export async function createStoolBloodRecord(input: {
  patientId: string; observation: StoolBloodObservation; time: string; notes: string; recordedBy: string
}): Promise<StoolBloodRecord> {
  const recordedBy = input.recordedBy.trim().toLowerCase()
  if (!input.patientId || !recordedBy || !Object.prototype.hasOwnProperty.call(STOOL_BLOOD_OPTIONS, input.observation) || input.notes.trim().length > 240) {
    throw new Error('invalid_stool_blood_record')
  }
  const payload = {
    patient_id: input.patientId, observation: input.observation, occurred_at: stoolBloodTimeIso(input.time),
    notes: input.notes.trim() || null, recorded_by: recordedBy,
  }
  if (isDemoMode()) {
    const record: StoolBloodRecord = { ...payload, id: crypto.randomUUID(), created_at: new Date().toISOString() }
    const state = loadState()
    saveState({ ...state, stoolBloodRecords: [...(state.stoolBloodRecords ?? []), record] })
    // 被瀏覽器拒絕的本機寫入不能顯示成功，否則照護者會以為觀察已留下。
    if (isPersistenceFailed()) throw new Error('demo_storage_failed')
    return record
  }
  const { data, error } = await supabase.from('stool_blood_records').insert(payload).select('*').single()
  if (error) throw error
  return data as StoolBloodRecord
}

export async function deleteStoolBloodRecord(patientId: string, id: string): Promise<void> {
  if (isDemoMode()) {
    const state = loadState()
    saveState({ ...state, stoolBloodRecords: (state.stoolBloodRecords ?? []).filter(record => !(record.id === id && record.patient_id === patientId)) })
    if (isPersistenceFailed()) throw new Error('demo_storage_failed')
    return
  }
  // 同時帶病人與紀錄 ID；真正的寫入權限仍由 RLS 每次重查。
  // RLS 拒絕 DELETE 可能只影響零列且沒有 error；必須取得已刪列，才能宣告這筆確實刪除。
  const { error } = await supabase.from('stool_blood_records').delete().eq('patient_id', patientId).eq('id', id).select('id').single()
  if (error) throw error
}
