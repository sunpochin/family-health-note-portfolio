/*
檔案用途：交接偏好的型別、輸入檢查與病人範圍 RPC；不保存瀏覽器快取。
所在層：src/lib；介面只能提交內容，操作者與時間由資料庫產生。
主要關聯：useCareHandbook、read_care_handbook、save_care_preference。
*/
import { supabase } from './supabase'

export const HANDBOOK_CATEGORIES = ['routine', 'communication', 'tip', 'allergy', 'contact'] as const
export const HANDBOOK_SOURCES = ['self', 'family', 'caregiver', 'unconfirmed'] as const
export type HandbookCategory = typeof HANDBOOK_CATEGORIES[number]
export type HandbookOrigin = typeof HANDBOOK_SOURCES[number]
export interface CarePreference {
  id: string; patient_id: string; category: HandbookCategory; content: string
  source: HandbookOrigin; source_note: string; revision: number; updated_at: string
}
export interface HandbookPreferences {
  patient_id: string; user_id: string; patient_name: string; can_record: boolean
  read_at: string; preferences: CarePreference[]
}
export interface PreferenceDraft {
  id: string; revision: number | null; category: HandbookCategory; content: string
  source: HandbookOrigin; source_note: string
}
export const emptyPreference = (category: HandbookCategory = 'routine'): PreferenceDraft => ({
  id: crypto.randomUUID(), revision: null, category, content: '', source: 'unconfirmed', source_note: '',
})
export function validPreference(draft: PreferenceDraft) {
  return HANDBOOK_CATEGORIES.includes(draft.category) && HANDBOOK_SOURCES.includes(draft.source)
    && [...draft.content.trim()].length > 0 && [...draft.content.trim()].length <= 1000
    && [...draft.source_note.trim()].length <= 120
}
export function parseHandbookPreferences(data: unknown, patientId: string, userId: string): HandbookPreferences {
  const value = data as HandbookPreferences | null
  if (!value || value.patient_id !== patientId || value.user_id !== userId || typeof value.patient_name !== 'string'
    || typeof value.can_record !== 'boolean' || !Number.isFinite(Date.parse(value.read_at)) || !Array.isArray(value.preferences)
    || value.preferences.some(p => !p || p.patient_id !== patientId || typeof p.id !== 'string'
      || !Number.isInteger(p.revision) || p.revision < 1 || !Number.isFinite(Date.parse(p.updated_at))
      || typeof p.content !== 'string' || typeof p.source_note !== 'string' || !validPreference(p))) {
    throw new Error('handbook_invalid_response')
  }
  return value
}
export async function readHandbookPreferences(patientId: string, userId: string) {
  const { data, error } = await supabase.rpc('read_care_handbook', { p_patient_id: patientId }).abortSignal(AbortSignal.timeout(15_000))
  if (error) throw error
  return parseHandbookPreferences(data, patientId, userId)
}
export async function saveCarePreference(patientId: string, draft: PreferenceDraft, remove = false) {
  if (!patientId || (!remove && !validPreference(draft))) throw new Error('handbook_invalid')
  const { error } = await supabase.rpc('save_care_preference', {
    p_patient_id: patientId, p_id: draft.id, p_expected_revision: draft.revision,
    p_category: draft.category, p_content: draft.content.trim(), p_source: draft.source,
    p_source_note: draft.source_note.trim(), p_delete: remove,
  }).abortSignal(AbortSignal.timeout(15_000))
  if (error) throw error
}
