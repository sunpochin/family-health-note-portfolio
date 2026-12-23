/*
檔案用途：保存與讀取使用者上一次選擇的活躍照護對象偏好。
所在層：src/lib；為偏好設定持久層。
主要關聯：由 App.tsx 登入與切換對象時載入及寫入。
*/
import { supabase } from '../supabase'

export function resolveActivePatientPreference<T extends string>(savedPatientId: string | null, accessiblePatientIds: readonly T[], fallbackPatientId: T, _ownPatientId?: T | null): T {
  // 偏好只能恢復仍在授權清單內的 UUID；以授權清單元素回傳，同時維持 Branded PatientId 型別不被放寬。
  const matched = savedPatientId ? accessiblePatientIds.find(id => id === savedPatientId) : undefined
  return matched ?? fallbackPatientId
}

export async function readActivePatientPreference(profileEmail: string): Promise<string | null> {
  const { data, error } = await supabase.from('active_patient_preferences').select('patient_id').eq('profile_email', profileEmail.toLowerCase()).maybeSingle()
  if (error) throw error
  return data?.patient_id ?? null
}

export async function saveActivePatientPreference(profileEmail: string, patientId: string) {
  const { error } = await supabase.from('active_patient_preferences').upsert({ profile_email: profileEmail.toLowerCase(), patient_id: patientId, updated_at: new Date().toISOString() }, { onConflict: 'profile_email' })
  if (error) throw error
}
